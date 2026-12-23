"""Optional UI regression: start Vite, then run `python web/tests/test_transcript.py` with Playwright + Chromium.
RELAY_TEST_URL overrides the Vite URL. /ws, /auth/session and /usage are isolated from real profiles.
"""
import base64
import json
import os
import re
import unittest
from playwright.sync_api import expect, sync_playwright


IMAGE = {"type": "image", "mimeType": "image/gif", "data": "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="}
OTHER_IMAGE = {**IMAGE, "data": "R0lGODlhAQABAIAAAAD/AP///ywAAAAAAQABAAACAUwAOw=="}
FILE = {"name": "pixel.gif", "mimeType": IMAGE["mimeType"], "buffer": base64.b64decode(IMAGE["data"])}


class TranscriptTest(unittest.TestCase):
    def setUp(self):
        driver = sync_playwright().start()
        self.addCleanup(driver.stop)
        browser = driver.chromium.launch()
        self.addCleanup(browser.close)
        context = browser.new_context(viewport={"width": 800, "height": 800})
        self.page = context.new_page()
        self.direct = []
        self.home = False
        self.drop_next = False
        self.unknown_next = False
        self.hold = None
        self.directories = {}
        self.info = {"id": "fixture", "sessionId": "fixture", "storageId": "root", "status": "ready", "cwd": ".", "approval": "always-ask"}
        self.editor_update = None
        self.page.route("**/auth/session", lambda route: route.fulfill(json={"expiresAt": None}))
        self.page.route(re.compile(r"/usage(?:\?|$)"), lambda route: route.fulfill(json={"provider": "fixture", "generatedAt": 0, "accounts": []}))
        self.page.route_web_socket("**/ws*", self.connect)
        self.page.goto(os.environ.get("RELAY_TEST_URL", "http://127.0.0.1:5173"))
        self.draft = self.page.get_by_role("textbox", name="Сообщение для ассистента")
        self.tail = self.page.locator("[data-message-key='599']")
        expect(self.tail).to_be_attached()

    def connect(self, socket):
        self.socket = socket
        socket.on_message(self.respond)
        if self.home:
            self.push(type="gui_hello", tabs=[], cwd=".")
            return
        self.push(type="gui_hello", tabs=[{"info": self.info, "title": "Fixture"}], activeChatId="fixture", cwd=".")
        transcript = [{"key": str(i), "message": {"role": "user", "content": "needle" if i in (4, 598) else str(i)}} for i in range(600)]
        self.snapshot(self.info, transcript, editorUpdate=self.editor_update)

    def snapshot(self, info, transcript, **fields):
        self.push(type="gui_snapshot", chatId=info["id"], snapshot={"info": info, "transcript": transcript,
                  "tools": {}, "subagents": {}, "dialogs": [], "widgets": {}, "statuses": {}, "commands": [], **fields})

    def tab(self, info, label):
        self.push(type="gui_tab", chatId=info["id"], tab={"info": info, "title": label})
        self.snapshot(info, [{"key": label, "message": {"role": "user", "content": label}}])
        self.page.locator(".tab-label", has_text=label).click()
        expect(self.page.locator(f"[data-message-key='{label}']")).to_be_attached()

    def reply(self, frame, data):
        self.push(type="response", id=frame["id"], command=frame["type"], success=True, data=data)

    def barrier(self, marker):
        self.push(type="notice", message=marker)
        expect(self.page.locator(".toast")).to_contain_text(marker)

    def push(self, **frame):
        self.socket.send(json.dumps({"chatId": "fixture", **frame}))

    def respond(self, raw):
        frame = json.loads(raw)
        if frame["type"] in ("gui_create", "prompt", "abort_and_prompt", "resume"):
            self.direct.append(frame["type"])
            if self.drop_next:
                self.drop_next = False
                self.socket.close(code=1001, reason="fixture disconnect")
                return
            if self.unknown_next:
                self.unknown_next = False
                self.push(type="response", id=frame["id"], command=frame["type"], success=False,
                          code="RPC_OUTCOME_UNKNOWN", error="Outcome unknown")
                return
        if frame["type"] == self.hold:
            self.hold = None
            self.held = frame
            self.push(type="notice", message="RPC held: " + frame["type"])
            return
        if frame["type"] == "gui_list_dir":
            if frame.get("path", "").startswith("/root/"):
                self.directories[frame["path"]] = frame
                self.push(type="notice", message=frame["path"])
            else:
                self.reply(frame, {"path": "/root", "dirs": ["first", "second"]})
            return
        if frame["type"] == "gui_schedule_list":
            self.reply(frame, [])
            return
        if frame["type"] == "gui_agent_transcript":
            self.reply(frame, {"messages": [], "nextByte": 0})
            return
        self.reply(frame, {"records": []} if frame["type"] == "get_btw_history" else [] if frame["type"] in ("gui_list_sessions", "gui_codex_profiles") else {})

    def test_late_schedule_ack_preserves_the_next_request(self):
        self.page.get_by_role("button", name="Действия сессии").click()
        self.page.get_by_role("button", name="Автоматизация Relay").click()
        dialog = self.page.get_by_role("dialog", name="Автоматизация Relay")
        text = dialog.get_by_role("textbox", name="Запрос")
        text.fill("первое")
        dialog.get_by_label("Или через минут").fill("5")
        self.hold = "gui_schedule_add"
        submit = dialog.get_by_role("button", name="Запланировать")
        submit.click()
        expect(self.page.locator(".toast")).to_contain_text("RPC held")
        text.fill("следующее")
        self.reply(self.held, [])
        expect(submit).to_be_enabled()
        expect(text).to_have_value("следующее")

    def test_blocked_browser_storage_does_not_break_the_editor(self):
        self.page.add_init_script("Object.defineProperty(window, 'localStorage', {get() {throw new DOMException('Denied', 'SecurityError')}})")
        self.page.reload()
        expect(self.tail).to_be_attached()
        self.draft.fill("без хранилища")
        expect(self.draft).to_have_value("без хранилища")

    def test_large_task_list_leaves_space_for_messages_and_editor(self):
        phases = [{"name": str(i), "tasks": [{"content": "длинный текст " * 20}]} for i in range(80)]
        self.push(type="gui_state", state={"sessionId": "fixture", "todoPhases": phases})
        tasks = self.page.locator(".todo-phases")
        expect(tasks.locator(".todo-phase").last).to_contain_text("длинный текст")
        self.assertTrue(tasks.evaluate("e => e.scrollHeight > e.clientHeight && e.clientHeight <= innerHeight / 4"))
        expect(self.draft).to_be_in_viewport()
        expect(self.tail).to_be_in_viewport()

    def test_newer_agent_event_does_not_retarget_a_draft(self):
        first = {"name": "worker", "id": "first", "status": "running", "updatedAt": 1}
        self.push(type="gui_agent_update", agent=first)
        self.barrier("worker ready")
        self.page.keyboard.press("Alt+a")
        steering = self.page.get_by_role("textbox", name="Уточнение для подагента")
        steering.fill("только для первого")
        self.push(type="gui_agent_update", agent={**first, "id": "second", "updatedAt": 2})
        expect(self.page.locator(".agent-runs button").first).to_contain_text("second")
        expect(steering).to_have_value("только для первого")
        expect(steering).to_have_attribute("placeholder", re.compile("first"))

    def test_find_hidden_match_wrap_reset_and_tail(self):
        page = self.page
        rows = page.locator("[data-message-key]")
        expect(rows).to_have_count(200)
        expect(page.locator("[data-message-key='4']")).to_have_count(0)
        page.keyboard.press("Control+f")
        query = page.get_by_role("textbox", name="Поиск по переписке")
        query.fill("needle")
        hit = page.locator(".message.search-hit")
        for key, keypress in [("4", None), ("598", "Enter"), ("4", "Enter"), ("598", "Shift+Enter")]:
            if keypress:
                query.press(keypress)
            expect(hit).to_have_attribute("data-message-key", key)
            expect(hit).to_be_in_viewport()
            expect(rows).to_have_count(200)
        query.fill("")
        expect(hit).to_have_count(0)
        expect(page.locator("[data-message-key='599']")).to_be_in_viewport()
        query.fill("needle")
        query.press("Escape")
        expect(query).to_have_count(0)
        expect(hit).to_have_count(0)
        self.push(type="message_end", messageId="600", message={"role": "user", "content": "new tail"})
        expect(page.locator("[data-message-key='600']")).to_be_in_viewport()
        expect(rows).to_have_count(200)
        page.keyboard.press("Control+f")
        expect(query).to_have_value("")

    def test_collapsed_tool_reveals_latest_result_and_retains_arguments_at_end(self):
        page = self.page
        self.push(type="message_end", messageId="call", message={"role": "assistant", "content": [
            {"type": "toolCall", "id": "t1", "name": "read", "arguments": {"path": "report.md"}}]})
        self.push(type="tool_execution_start", toolCallId="t1", toolName="read")
        self.push(type="tool_execution_update", toolCallId="t1", partialResult="first partial")
        self.push(type="tool_execution_update", toolCallId="t1", partialResult="latest partial")
        card = page.locator("[data-message-key='call'] .tool-card")
        expect(card.locator(".tool-content")).to_have_count(0)
        card.locator("summary").click()
        expect(card).to_contain_text("latest partial")
        self.push(type="tool_execution_end", toolCallId="t1", result="final output")
        expect(card).to_contain_text("Готово")
        expect(card).to_contain_text("report.md")
        expect(card).to_contain_text("final output")
        expect(card).not_to_contain_text("partial")

    def test_reading_position_survives_new_messages(self):
        page = self.page
        page.locator(".message-scroll").evaluate("el => el.scrollTop = 0")
        jump = page.get_by_role("button", name="К последнему сообщению")
        expect(jump).to_be_visible()
        first = page.locator("[data-message-key='400']")
        expect(first).to_be_in_viewport()
        self.push(type="message_end", messageId="600", message={"role": "user", "content": "new tail"})
        expect(page.get_by_role("button", name=re.compile("Показать позже"))).to_be_attached()
        expect(first).to_be_in_viewport()
        jump.click()
        expect(page.locator("[data-message-key='600']")).to_be_in_viewport()

    def test_lazy_history_preserves_anchor_during_stream_and_reaches_the_tail(self):
        def rows(start, end):
            return [{"key": f"lazy-{i}", "message": {"role": "user", "content": str(i)}} for i in range(start, end)]

        page = self.page
        self.hold = "gui_history_page"
        self.snapshot(self.info, rows(80, 160), historyOffset=80, historyId="journal")
        area = page.locator(".message-scroll")
        anchor = page.locator("[data-message-key='lazy-80']")
        expect(page.locator("[data-message-key='lazy-159']")).to_be_in_viewport()
        self.assertEqual(self.hold, "gui_history_page")
        area.evaluate("el => el.scrollTop = 0")
        expect(page.locator(".toast")).to_contain_text("RPC held")
        before = anchor.bounding_box()["y"]
        self.assertEqual(self.held["before"], 80)
        self.reply(self.held, {"historyOffset": 0, "historyId": "journal", "transcript": rows(0, 80), "tools": {}})
        expect(page.locator("[data-message-key='lazy-0']")).to_be_attached()
        self.assertAlmostEqual(anchor.bounding_box()["y"], before, delta=1)
        self.push(type="agent_start")
        self.push(type="message_start", messageId="stream", message={"role": "assistant", "content": "first"})
        for n in range(1, 8):
            self.push(type="message_update", messageId="stream", message={"role": "assistant", "content": "word " * (100 * n)})
        self.barrier("streaming")
        self.assertAlmostEqual(anchor.bounding_box()["y"], before, delta=1)
        page.get_by_role("button", name="К последнему сообщению").click()
        self.push(type="message_end", messageId="stream", message={"role": "assistant", "content": "final " * 1200})
        expect(page.locator("[data-message-key='stream']")).to_contain_text("final")
        page.wait_for_function("() => {const e=document.querySelector('.message-scroll'); return e.scrollHeight-e.scrollTop-e.clientHeight < 2}")

    def test_search_reads_unloaded_history_and_restores_the_live_tail(self):
        self.hold = "gui_history_search"
        self.snapshot(self.info, [{"key": "last", "message": {"role": "user", "content": "сейчас"}}],
                      historyId="journal", historyOffset=2)
        expect(self.page.locator("[data-message-key='last']")).to_be_visible()
        self.page.keyboard.press("Control+f")
        query = self.page.get_by_role("textbox", name="Поиск по переписке")
        query.fill("раньше")
        expect(self.page.locator(".toast")).to_contain_text("RPC held")
        self.assertEqual(self.held["query"], "раньше")
        self.hold = "gui_history_hit"
        self.reply(self.held, {"historyId": "journal", "hits": [{"index": 0, "key": "first", "snippet": "раньше"}]})
        expect(self.page.locator(".toast")).to_contain_text("RPC held: gui_history_hit")
        self.assertEqual(self.held["type"], "gui_history_hit")
        self.assertEqual(self.held["index"], 0)
        self.reply(self.held, {"historyOffset": 0, "historyId": "journal", "tools": {}, "transcript": [
            {"key": "first", "message": {"role": "user", "content": "раньше"}},
            {"key": "second", "message": {"role": "user", "content": "ещё"}}]})
        expect(self.page.locator(".message.search-hit")).to_have_attribute("data-message-key", "first")
        query.press("Escape")
        expect(self.page.locator("[data-message-key='last']")).to_be_in_viewport()

    def test_loop_exposes_only_steering_while_running_or_paused(self):
        for status in ("running", "paused"):
            self.snapshot(self.info, [], promptLoop={"status": status}, state={"isStreaming": True})
            mode = self.page.get_by_role("combobox", name="Режим отправки во время ответа")
            expect(mode).to_be_disabled()
            expect(mode).to_have_value("steer")
            self.hold = "prompt"
            self.draft.fill(status)
            self.draft.press("Enter")
            expect(self.page.locator(".toast")).to_contain_text("RPC held")
            self.assertEqual(self.held["streamingBehavior"], "steer")
            self.reply(self.held, {})
            expect(self.draft).to_have_value("")
            self.barrier(status)

    def test_updates_do_not_drag_reader_back_even_near_the_end(self):
        area = self.page.locator(".message-scroll")
        area.evaluate("el => el.scrollTop -= 32")
        expect(self.page.get_by_role("button", name="К последнему сообщению")).to_be_visible()
        before = self.tail.bounding_box()
        self.push(type="gui_stats", stats={"contextUsage": {"tokens": 1024, "contextWindow": 32000}})
        expect(self.page.get_by_role("meter")).to_be_visible()
        self.push(type="message_start", messageId="next", message={"role": "assistant", "content": "next"})
        self.push(type="message_update", messageId="next", message={"role": "assistant", "content": "long " * 1000})
        self.barrier("new output")
        after = self.tail.bounding_box()
        for axis in ("x", "y"):
            self.assertAlmostEqual(after[axis], before[axis], delta=1)

    def test_queue_recovery_is_idempotent_after_a_lost_reply(self):
        self.push(type="agent_start")
        self.draft.fill("мой текст")
        self.hold = "abort_and_restore_queue"
        self.page.get_by_role("button", name="Другие варианты остановки").click()
        self.page.get_by_role("button", name="Остановить и вернуть очередь").click()
        expect(self.page.locator(".toast")).to_contain_text("RPC held")
        recovery = {"id": self.held["id"], "items": [{"text": "из очереди", "images": [IMAGE]}]}
        self.socket.close(code=1001, reason="lost reply")
        expect(self.page.locator(".reconnect-banner")).to_be_visible()
        expect(self.page.locator(".reconnect-banner")).to_have_count(0)
        for attempt in range(2):
            self.hold = "gui_queue_received"
            self.snapshot(self.info, [], queueRecovery=recovery)
            expect(self.page.locator(".toast")).to_contain_text("RPC held")
            self.assertEqual(self.held["recoveryId"], recovery["id"])
            self.reply(self.held, {})
            self.barrier(f"recovered {attempt}")
            expect(self.draft).to_have_value("мой текст\nиз очереди")
            expect(self.page.locator(".attachment")).to_have_count(1)

    def test_tree_text_cannot_silently_overwrite_existing_draft(self):
        self.draft.fill("важный текст")
        self.page.once("dialog", lambda dialog: dialog.dismiss())
        self.push(type="extension_ui_request", method="set_editor_text", id="tree", text="другой текст")
        self.barrier("declined")
        expect(self.draft).to_have_value("важный текст")
        self.page.once("dialog", lambda dialog: dialog.accept())
        self.push(type="extension_ui_request", method="set_editor_text", id="tree-2", text="новый текст")
        expect(self.draft).to_have_value("новый текст")

    def test_new_chat_shortcut_does_not_destroy_an_approval_answer(self):
        self.push(type="extension_ui_request", method="editor", id="question", title="Ответ для OMP")
        field = self.page.get_by_role("textbox", name="Ответ для OMP")
        field.fill("не потерять")
        field.press("Alt+n")
        expect(field).to_have_value("не потерять")
        expect(self.page.get_by_role("dialog", name="Новый чат")).to_have_count(0)

    def test_successful_tab_allocation_is_not_prompt_admission(self):
        self.home = True
        self.push(type="gui_closed")
        expect(self.page.get_by_text("Что будем делать?", exact=True)).to_be_visible()
        self.hold = "gui_create"
        self.draft.fill("ждёт OMP")
        self.draft.press("Enter")
        expect(self.page.locator(".toast")).to_contain_text("RPC held")
        pending = {**self.info, "initialPending": True, "initialRequestId": self.held["id"], "status": "starting"}
        self.push(type="gui_tab", tab={"info": pending, "title": "Starting"})
        self.snapshot(pending, [])
        self.reply(self.held, pending)
        expect(self.draft).to_have_attribute("readonly", "")
        self.page.reload()
        expect(self.draft).to_have_value("ждёт OMP")
        expect(self.page.locator(".composer-width [role=alert]")).to_contain_text("мог принять")

    def test_another_window_keeps_its_newer_draft(self):
        self.draft.fill("старый текст")
        other = self.page.context.new_page()
        other.route("**/auth/session", lambda route: route.fulfill(json={"expiresAt": None}))
        other.route(re.compile(r"/usage(?:\?|$)"), lambda route: route.fulfill(json={"accounts": []}))
        first_socket = self.socket
        other.route_web_socket("**/ws*", self.connect)
        other.goto(self.page.url)
        editor = other.get_by_role("textbox", name="Сообщение для ассистента")
        expect(editor).to_have_value("старый текст")
        editor.fill("новая версия")
        self.socket = first_socket
        self.draft.fill("параллельная правка")
        expect(self.page.get_by_text("Черновик изменён в другом окне", exact=False)).to_be_visible()
        self.draft.press("Enter")
        expect(self.draft).to_have_value("")
        other.reload()
        expect(editor).to_have_value("новая версия")

    def test_partial_message_replaces_orphan_and_is_searchable(self):
        page = self.page
        self.push(type="tool_execution_start", toolCallId="read1", toolName="read")
        expect(page.locator(".tool-card")).to_have_count(1)
        self.push(type="message_start", messageId="partial", message={"role": "assistant", "content": "initial"})
        for text in ["interim", "updated words"]:
            self.push(type="message_update", messageId="partial", message={"role": "assistant", "content": [
                {"type": "text", "text": text}, {"type": "toolCall", "id": "read1", "name": "read"}]})
        row = page.locator("[data-message-key='partial']")
        expect(row).to_contain_text("updated words")
        expect(row.locator(".tool-card")).to_have_count(1)
        expect(page.locator(".tool-card")).to_have_count(1)
        page.keyboard.press("Control+f")
        page.get_by_role("textbox", name="Поиск по переписке").fill("updated words")
        expect(page.locator(".message.search-hit")).to_have_attribute("data-message-key", "partial")

    def test_failed_process_does_not_leave_unstarted_tool_running(self):
        self.snapshot({**self.info, "status": "failed"}, [{"key": "lost", "message": {"role": "assistant",
                      "content": [{"type": "toolCall", "id": "missing", "name": "read"}]}}])
        expect(self.page.locator("[data-message-key='lost'] .tool-status")).to_have_text("Ошибка")

    def test_replayed_restore_respects_edited_text_and_removed_images(self):
        self.editor_update = {"id": "restored", "text": "first", "images": [IMAGE, OTHER_IMAGE], "outcomeUnknown": True}
        self.push(type="gui_restore_draft", error="unknown", **self.editor_update)
        expect(self.draft).to_have_value("first")
        remove = self.page.get_by_role("button", name="Убрать изображение")
        remove.first.click()
        self.draft.fill("newer")
        self.page.reload()
        expect(self.draft).to_have_value("newer")
        expect(remove).to_have_count(1)
        expect(self.page.locator(".attachment img")).to_have_attribute("src", "data:image/gif;base64," + OTHER_IMAGE["data"])
        remove.click()
        self.draft.fill("")
        self.page.reload()
        expect(self.tail).to_be_attached()
        expect(self.draft).to_have_value("")
        expect(remove).to_have_count(0)
        expect(self.page.locator(".composer-width [role=alert]")).to_have_count(0)

    def test_first_request_pending_requires_close_confirmation(self):
        info = {**self.info, "initialPending": True}
        self.tab(info, "Starting")
        self.hold = "gui_close"
        dialogs = []

        def cancel(dialog):
            dialogs.append(dialog.type)
            dialog.dismiss()

        self.page.once("dialog", cancel)
        self.page.locator(".close-tab").click()
        self.assertEqual(dialogs, ["confirm"])
        self.assertEqual(self.hold, "gui_close")
        self.push(type="gui_initial_sent")
        self.draft.fill("next request")
        expect(self.page.locator(".send-button")).to_be_enabled()

    def test_definite_rejection_does_not_leave_uncertainty_after_reload(self):
        self.hold = "prompt"
        self.draft.fill("rejected")
        self.draft.press("Enter")
        expect(self.page.locator(".toast")).to_contain_text("RPC held")
        self.push(type="response", id=self.held["id"], command="prompt", success=False, error="not accepted")
        expect(self.page.locator(".toast")).to_contain_text("not accepted")
        self.page.reload()
        expect(self.draft).to_have_value("rejected")
        expect(self.page.locator(".composer-width [role=alert]")).to_have_count(0)

    def test_reload_during_submission_requires_confirmation(self):
        self.hold = "prompt"
        self.draft.fill("unacknowledged")
        self.draft.press("Enter")
        expect(self.page.locator(".toast")).to_contain_text("RPC held")
        self.page.reload()
        expect(self.draft).to_have_value("unacknowledged")
        expect(self.page.locator(".composer-width [role=alert]")).to_contain_text("мог принять")
        self.page.once("dialog", lambda dialog: dialog.dismiss())
        self.draft.press("Enter")
        self.assertEqual(self.direct, ["prompt"])

    def test_background_acknowledgement_clears_only_the_sent_revision(self):
        for newer in ("", "typed while sending"):
            self.hold = "prompt"
            self.draft.fill("submitted")
            self.draft.press("Enter")
            expect(self.page.locator(".toast")).to_contain_text("RPC held")
            self.assertEqual(self.held["expectedSessionId"], "fixture")
            if newer:
                self.draft.fill(newer)
            self.tab({**self.info, "id": "other", "sessionId": "different"}, "Other")
            self.draft.fill("unrelated")
            self.reply(self.held, {})
            self.barrier("acknowledged")
            expect(self.draft).to_have_value("unrelated")
            self.page.reload()
            expect(self.tail).to_be_attached()
            expect(self.draft).to_have_value(newer)
            expect(self.page.locator(".composer-width [role=alert]")).to_have_count(0)

    def test_reopen_by_session_keeps_text_not_closed_tab_files_or_another_profile(self):
        self.draft.fill("my draft")
        self.page.locator(".composer input[type=file]").set_input_files(FILE)
        expect(self.page.locator(".attachment")).to_have_count(1)
        self.push(type="gui_closed")
        expect(self.page.get_by_text("Что будем делать?", exact=True)).to_be_visible()
        self.draft.fill("home draft")
        reopened = {**self.info, "id": "new-tab"}
        self.tab(reopened, "Reopened")
        expect(self.draft).to_have_value("my draft")
        expect(self.page.locator(".attachment")).to_have_count(0)
        self.tab({**reopened, "sessionId": "another"}, "Different")
        expect(self.draft).to_have_value("")
        self.draft.fill("separate")
        self.tab({**reopened, "storageId": "other-root"}, "Profile")
        expect(self.draft).to_have_value("")
        self.tab(reopened, "Original")
        expect(self.draft).to_have_value("my draft")
        self.push(type="gui_closed", chatId="new-tab")
        expect(self.draft).to_have_value("home draft")

    def test_edit_replaces_only_after_confirmation_including_image_only_messages(self):
        page = self.page
        self.draft.fill("unfinished")
        page.locator(".composer input[type=file]").set_input_files(FILE)
        expect(page.locator(".attachment")).to_have_count(1)
        self.push(type="message_end", messageId="photo", message={"role": "user", "content": [OTHER_IMAGE]})
        edit = page.locator("[data-message-key='photo']").get_by_role("button", name="Править в поле ввода")
        page.once("dialog", lambda dialog: dialog.dismiss())
        edit.click()
        expect(self.draft).to_have_value("unfinished")
        expect(page.locator(".attachment img")).to_have_attribute("src", "data:image/gif;base64," + IMAGE["data"])
        page.once("dialog", lambda dialog: dialog.accept())
        edit.click()
        expect(self.draft).to_have_value("")
        expect(page.locator(".attachment img")).to_have_attribute("src", "data:image/gif;base64," + OTHER_IMAGE["data"])
        page.once("dialog", lambda dialog: dialog.accept())
        self.tail.get_by_role("button", name="Править в поле ввода").click()
        expect(self.draft).to_have_value("599")
        expect(page.locator(".attachment")).to_have_count(0)

    def test_mixed_file_read_locks_submission_and_duplicate_uploads(self):
        page = self.page
        page.evaluate('''() => {
            File.prototype.text = () => new Promise(resolve => { window.finishRead = () => resolve('file contents'); });
        }''')
        self.draft.fill("prefix")
        upload = page.locator(".composer input[type=file]")
        upload.set_input_files([{"name": "slow.txt", "mimeType": "text/plain", "buffer": b"file contents"}, FILE, FILE, FILE])
        expect(page.locator(".send-button")).to_be_disabled()
        self.draft.press("Enter")
        upload.set_input_files([FILE, FILE])
        page.evaluate("window.finishRead()")
        expect(self.draft).to_have_value("prefix\n\n```slow.txt\nfile contents\n```")
        expect(page.locator(".attachment")).to_have_count(3)
        upload.set_input_files([FILE, FILE])
        expect(page.locator(".attachment")).to_have_count(4)
        expect(page.locator(".send-button")).to_be_enabled()
        self.assertEqual(self.direct, [])

    def test_late_btw_does_not_open_in_other_chat(self):
        self.hold = "btw"
        self.draft.fill("/btw side question")
        self.draft.press("Enter")
        expect(self.page.locator(".toast")).to_contain_text("RPC held")
        self.tab({**self.info, "id": "other", "sessionId": "different"}, "Other")
        self.reply(self.held, {})
        self.barrier("answered")
        expect(self.page.get_by_role("dialog")).to_have_count(0)
        self.page.locator(".tab-label", has_text="Fixture").click()
        expect(self.tail).to_be_attached()
        expect(self.draft).to_have_value("")

    def test_late_directory_response_cannot_change_picked_path(self):
        page = self.page
        page.get_by_role("button", name="Новая вкладка").click()
        page.get_by_role("button", name="Обзор папок").click()
        for name in ("first", "second"):
            page.locator(".dir-row", has_text=name).click()
            expect(page.locator(".toast")).to_contain_text("/root/" + name)
        for name in ("second", "first"):
            path = "/root/" + name
            self.reply(self.directories[path], {"path": path, "dirs": []})
            self.barrier("listed " + name)
        page.get_by_role("button", name="Выбрать эту папку").click()
        expect(page.locator("#cwd")).to_have_value("/root/second")

    def test_disconnect_keeps_draft_until_confirmed(self):
        page = self.page
        draft = page.get_by_role("textbox", name="Сообщение для ассистента")
        self.drop_next = True
        draft.fill("uncertain prompt")
        draft.press("Enter")
        warning = page.locator(".composer-width [role=alert]")
        expect(warning).to_contain_text("мог принять")
        expect(page.get_by_role("button", name="Отправить", exact=True)).to_be_enabled()
        page.reload()
        expect(draft).to_have_value("uncertain prompt")
        expect(warning).to_contain_text("мог принять")
        page.once("dialog", lambda dialog: dialog.dismiss())
        draft.press("Enter")
        expect(draft).to_have_value("uncertain prompt")
        self.assertEqual(self.direct, ["prompt"])
        page.once("dialog", lambda dialog: dialog.accept())
        draft.press("Enter")
        expect(draft).to_have_value("")
        self.assertEqual(self.direct, ["prompt", "prompt"])

    def test_first_message_cannot_be_resent_without_confirmation(self):
        page = self.page
        self.home = True
        self.socket.close(code=1001, reason="fixture reconnect")
        expect(page.get_by_text("Что будем делать?", exact=True)).to_be_visible()
        draft = page.get_by_role("textbox", name="Сообщение для ассистента")
        draft.fill("first message")
        self.drop_next = True
        draft.press("Enter")
        expect(page.locator(".composer-width [role=alert]")).to_contain_text("мог принять")
        expect(page.get_by_role("button", name="Отправить", exact=True)).to_be_enabled()
        page.once("dialog", lambda dialog: dialog.dismiss())
        draft.press("Enter")
        expect(draft).to_have_value("first message")
        self.assertEqual(self.direct, ["gui_create"])

    def test_resume_replace_and_restored_draft_require_confirmation(self):
        page = self.page
        draft = page.get_by_role("textbox", name="Сообщение для ассистента")
        for text, key, rpc in [(".", "Enter", "resume"), ("replacement", "Alt+Enter", "abort_and_prompt")]:
            if rpc == "abort_and_prompt":
                self.push(type="agent_start")
                expect(page.get_by_role("button", name="Остановить OMP", exact=True)).to_be_visible()
            draft.fill(text)
            self.unknown_next = True
            draft.press(key)
            expect(page.locator(".composer-width [role=alert]")).to_contain_text("мог принять")
            expect(draft).to_have_value(text)
            self.assertEqual(self.direct[-1], rpc)
            count = len(self.direct)
            page.once("dialog", lambda dialog: dialog.dismiss())
            draft.press(key)
            self.assertEqual(len(self.direct), count)

        self.push(type="gui_restore_draft", id="lost-admission", text="home draft", outcomeUnknown=True, error="unknown")
        expect(draft).to_have_value("home draft")
        expect(page.locator(".composer-width [role=alert]")).to_contain_text("мог принять")
        page.once("dialog", lambda dialog: dialog.dismiss())
        draft.press("Enter")
        self.assertEqual(self.direct, ["resume", "abort_and_prompt"])
        draft.fill("revised draft")
        expect(page.locator(".composer-width [role=alert]")).to_have_count(0)
        draft.press("Enter")
        expect(draft).to_have_value("")
        self.assertEqual(self.direct[-1], "prompt")


if __name__ == "__main__":
    unittest.main()
