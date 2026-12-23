"""UI regression: run against Vite with Playwright + Chromium; no OMP or real accounts are used."""
import json
import os
import re
import unittest
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright


class UsageTest(unittest.TestCase):
    def setUp(self):
        driver = sync_playwright().start()
        self.addCleanup(driver.stop)
        browser = driver.chromium.launch()
        self.addCleanup(browser.close)
        self.page = browser.new_page()
        self.manual = self._testMethodName.startswith('test_manual_')
        self.generation = 'fixture-generation'
        self.failed_profile = None
        if self.manual:
            self.page.route('**/healthz', lambda route: route.fulfill(json={
                'app': 'omp-workspace', 'manualUsage': True, 'generation': self.generation,
            }))
            self.page.clock.install()
        self.remaining = 0.6
        self.other_probe = None
        self.profile = "relay-codex-123456abcdef"
        self.profiles = [self.profile]
        self.requests = []
        self.excluded = False
        self.usage_queries = []
        self.info = {"id": "fixture", "sessionId": "fixture-session", "status": "ready", "cwd": ".", "approval": "always-ask"}
        self.new_remaining = 0.35
        self.page.route("**/auth/session", lambda route: route.fulfill(json={"expiresAt": None}))
        self.page.route(re.compile(r"/usage\?"), self.usage)
        self.page.route_web_socket("**/ws*", self.connect)
        self.page.goto(os.getenv("RELAY_TEST_URL", "http://127.0.0.1:5173"))

    def connect(self, socket):
        self.socket = socket
        socket.on_message(lambda raw: self.respond(socket, raw))
        socket.send(json.dumps({"type": "gui_hello", "tabs": [{"info": self.info, "title": "Fixture"}],
                                "activeChatId": "fixture", "cwd": "."}))
        self.snapshot()

    def snapshot(self, **changes):
        self.info.update(changes)
        self.socket.send(json.dumps({"type": "gui_tab", "chatId": "fixture", "tab": {"info": self.info, "title": "Fixture"}}))
        self.socket.send(json.dumps({"type": "gui_snapshot", "chatId": "fixture", "snapshot": {
            "info": self.info, "transcript": [{"key": "message", "message": {"role": "user", "content": "Контекст до смены"}}],
            "tools": {}, "subagents": {}, "dialogs": [], "widgets": {}, "statuses": {}, "commands": []}}))

    def respond(self, socket, raw):
        frame = json.loads(raw)
        command = frame["type"]
        self.requests.append(frame)
        isolated = frame.get("chatId") == "isolated" or self.info.get("activeProfile", self.info.get("profile")) == self.profile
        account = {"credentialId": 1, "provider": "openai-codex", "label": "Fixture account",
                   "type": "oauth", "detail": "fixture@example.test", "active": True}
        data = {}
        if command in ("gui_list_sessions", "gui_agents_catalog"):
            data = []
        elif command == "gui_codex_sharing":
            action = frame["action"]
            if action != "status":
                self.excluded = action == "exclude"
            data = {"account": "fixture", "excluded": self.excluded}
        elif command == "gui_codex_profiles":
            data = self.profiles
        elif command == "gui_switch_profile":
            self.snapshot(activeProfile=frame["profile"])
            data = self.info
        elif command in ("gui_codex_login", "gui_create"):
            data = {"id": "isolated", "profile": self.profile, "sessionId": "new-session", "status": "ready", "cwd": ".", "approval": "always-ask"}
            if command == "gui_codex_login" and not frame.get("chatId"):
                data.update(status="starting", codexLogin=frame["providerId"])
            socket.send(json.dumps({"type": "gui_tab", "chatId": "isolated", "tab": {"info": data, "title": "Isolated"}}))
            socket.send(json.dumps({"type": "gui_snapshot", "chatId": "isolated", "snapshot": {
                "info": data, "transcript": [], "tools": {}, "subagents": {}, "dialogs": [], "widgets": {}, "statuses": {}, "commands": []}}))
            if data.get("codexLogin"):
                socket.send(json.dumps({"type": "extension_ui_request", "id": "browser", "chatId": "isolated",
                                        "title": "Вход в Codex", "method": "open_url", "instructions": "Ожидаем входа",
                                        "launchUrl": "http://localhost:1455/launch", "url": "https://example.invalid/"}))
        elif command == "get_login_providers":
            data = {"providers": [
                {"id": "openai-codex", "name": "Codex", "available": True, "authenticated": self.remaining is not None},
                {"id": "fixture-other", "name": "Другой провайдер", "available": True, "authenticated": True},
            ]}
        elif command == "get_available_models":
            data = {"models": []}
        elif command == "get_logout_accounts":
            remaining = self.new_remaining if isolated else self.remaining
            data = {"accounts": [account] if frame["providerId"] == "openai-codex" and remaining is not None else []}
        elif command == "logout":
            if isolated:
                self.new_remaining = None
            else:
                self.remaining = None
        socket.send(json.dumps({"type": "response", "chatId": "fixture", "id": frame["id"],
                                "command": command, "success": True, "data": data}))

    def usage(self, route):
        query = parse_qs(urlsplit(route.request.url).query)
        provider = query["provider"][0]
        self.usage_queries.append(query)
        if self.manual and query.get('refresh') != ['1']:
            route.fulfill(status=503, json={'error': 'Автоопрос отключён.'})
            return
        if self.failed_profile and query.get('profile') == [self.failed_profile]:
            route.fulfill(status=502, json={'error': 'Временная ошибка'})
            return
        if provider == "fixture-other":
            self.other_probe = route
            return
        isolated = query.get("profile") == [self.profile]
        remaining = self.new_remaining if isolated else self.remaining
        email = "second@example.test" if isolated else "fixture@example.test"
        accounts = [] if remaining is None else [{"credentialId": 1, "email": email, "limits": [
            {"windowId": "5h", "label": "5 часов", "remainingFraction": remaining,
             "usedFraction": 1 - remaining, "status": "ok"},
        ]}]
        route.fulfill(json={"provider": provider, "generatedAt": 1, "accounts": accounts,
                            "deadAccounts": [], "rejectedAccounts": [] if self.manual else [{"email": "rejected@example.test", "usageAuthRejected": 401}]})

    def test_manual_sharing_toggle_does_not_probe_log_out_or_change_the_active_chat(self):
        page = self.page
        panel = page.locator('#codex-limits')
        toggle = page.locator('.limits-toggle')
        toggle.click()
        exclude = panel.get_by_role('button', name='Исключить из общего доступа')
        page.once('dialog', lambda d: d.dismiss())
        exclude.click()
        expect(panel).to_contain_text('В общем доступе')
        page.once('dialog', lambda d: d.accept())
        exclude.click()
        expect(panel).to_contain_text('Только личные чаты Relay')
        page.reload()
        toggle.click()
        page.once('dialog', lambda d: d.accept())
        panel.get_by_role('button', name='Вернуть в общий доступ').click()
        expect(exclude).to_be_enabled()
        self.assertEqual(self.usage_queries, [])
        self.assertEqual([r['action'] for r in self.requests if r['type'] == 'gui_codex_sharing'],
                         ['status', 'exclude', 'status', 'include'])
        self.assertFalse(any(r['type'] in ('gui_switch_profile', 'login', 'logout', 'prompt') for r in self.requests))

    def test_manual_limits_survive_expiry_reopen_reload_and_temporary_failure(self):
        page = self.page
        panel = page.locator('#codex-limits')
        toggle = page.locator('.limits-toggle')
        refresh = panel.get_by_role('button', name='Обновить лимиты')
        toggle.click()
        expect(refresh).to_be_enabled()
        expect(panel).to_contain_text('Нажмите «Обновить лимиты»')
        expect(panel).not_to_contain_text('0 из 0')
        self.assertEqual(self.usage_queries, [])
        refresh.click()
        expect(panel).to_contain_text('Доступно 2 из 2')
        expect(panel).to_contain_text('Проверено:')
        expect(panel).to_contain_text('35%')
        expect(panel).to_contain_text('60%')
        expect(refresh).to_be_enabled()
        self.assertEqual(len(self.usage_queries), 2)
        self.assertTrue(all(q.get('refresh') == ['1'] for q in self.usage_queries))
        page.clock.fast_forward(65_000)
        expect(panel).to_contain_text('35%')
        expect(panel).not_to_contain_text('недоступны')
        panel.get_by_role('button', name='Закрыть лимиты').click()
        expect(panel).not_to_be_visible()
        page.clock.fast_forward(300_000)
        toggle.click()
        expect(panel).to_contain_text('35%')
        expect(panel).to_contain_text('60%')
        expect(refresh).to_be_enabled()
        self.assertEqual(len(self.usage_queries), 2)
        self.failed_profile = self.profile
        self.remaining = 0.40
        refresh.click()
        expect(panel).to_contain_text('Не удалось обновить')
        expect(panel).to_contain_text('35%')
        expect(panel).to_contain_text('40%')
        self.failed_profile = None
        self.new_remaining = 0.21
        refresh.click()
        expect(panel).to_contain_text('21%')
        expect(panel).not_to_contain_text('Не удалось обновить')
        expect(refresh).to_be_enabled()
        self.assertEqual(len(self.usage_queries), 6)
        cache = page.evaluate("Object.keys(sessionStorage).filter(k => k.startsWith('relay.limits.')).map(k => sessionStorage[k])")
        self.assertEqual(len(cache), 2)
        for key in ('@', 'email', 'credentialId', 'accountId', 'orgName'):
            self.assertNotIn(key, str(cache))
        page.reload()
        toggle.click()
        expect(panel).to_contain_text('21%')
        expect(panel).to_contain_text('40%')
        expect(panel).not_to_contain_text('@example.test')
        self.generation = 'different-server'
        page.reload()
        toggle.click()
        expect(panel).to_contain_text('Нажмите «Обновить лимиты»')
        expect(panel).not_to_contain_text('21%')
        self.assertEqual(len(self.usage_queries), 6)

    def test_manual_limits_share_named_profile_with_chip_and_do_not_replay_after_switch(self):
        page = self.page
        panel = page.locator('#codex-limits')
        expect(page.locator('.usage-chip')).to_contain_text('вручную')
        self.snapshot(activeProfile=self.profile)
        expect(page.get_by_role('button', name='Профиль Codex', exact=True)).to_have_attribute('title', re.compile(self.profile))
        page.locator('.limits-toggle').click()
        refresh = panel.get_by_role('button', name='Обновить лимиты')
        refresh.click()
        expect(page.locator('.usage-chip')).to_contain_text('35%')
        expect(panel).to_contain_text('60%')
        expect(refresh).to_be_enabled()
        self.snapshot(activeProfile='')
        expect(page.locator('.usage-chip')).not_to_contain_text('35%')
        page.clock.fast_forward(180_000)
        expect(panel).to_contain_text('35%')
        expect(refresh).to_be_enabled()
        self.assertEqual(len(self.usage_queries), 2)
        self.assertFalse(any(f['type'] in ('gui_codex_login', 'login', 'logout', 'prompt') for f in self.requests))

    def test_usage_tracks_the_open_provider_and_updates_the_chip_after_account_actions(self):
        page = self.page
        chip = page.locator(".usage-chip")
        expect(chip).to_contain_text("60%")
        chip.click()
        dialog = page.get_by_role("dialog", name="Провайдеры и аккаунты")
        codex = dialog.locator(".provider-row").filter(has_text="openai-codex")
        other = dialog.locator(".provider-row").filter(has_text="fixture-other")
        with page.expect_request(re.compile(r"/usage\?provider=fixture-other")):
            other.get_by_role("button", name="Аккаунты", exact=True).click()
        expect(dialog.get_by_role("button", name="Обновляем…")).to_be_disabled()
        codex.get_by_role("button", name="Войти в новом профиле").click()
        expect(chip).to_contain_text("35%")
        self.assertEqual([r["type"] for r in self.requests if r["type"] in ("login", "logout", "gui_codex_login")], ["gui_codex_login"])
        expect(dialog).to_have_count(0)
        chip.click()
        expect(dialog).to_contain_text(self.profile)
        codex.get_by_role("button", name="Аккаунты", exact=True).click()
        refresh = dialog.get_by_role("button", name="Обновить лимиты")
        expect(refresh).to_be_enabled()
        expect(codex.get_by_text("rejected@example.test", exact=False)).to_be_visible()
        with page.expect_response(re.compile(r"/usage\?provider=fixture-other")):
            self.other_probe.fulfill(json={"provider": "fixture-other", "generatedAt": 1, "accounts": [],
                                           "rejectedAccounts": [{"email": "other@example.test"}]})
        expect(codex.get_by_text("other@example.test", exact=False)).to_have_count(0)
        expect(codex.get_by_text("35%", exact=True)).to_be_visible()
        self.new_remaining = 0.28
        refresh.click()
        expect(chip).to_contain_text("28%")
        expect(codex.get_by_text("28%", exact=True)).to_be_visible()
        page.once("dialog", lambda confirmation: confirmation.accept())
        codex.get_by_role("button", name="Отключить аккаунт Fixture account").click()
        expect(chip).to_contain_text("лимиты отклонены: 1")
        expect(codex.get_by_text("Fixture account", exact=True)).to_have_count(0)
        expect(codex.get_by_text("rejected@example.test", exact=False)).to_be_visible()
        dialog.get_by_role("button", name="Закрыть", exact=True).last.click()
        page.locator(".tab-label", has_text="Fixture").click()
        expect(chip).to_contain_text("60%")
        logout, = [r for r in self.requests if r["type"] == "logout"]
        self.assertEqual((logout["chatId"], logout["expectedProfile"]), ("isolated", self.profile))

    def test_switch_uses_existing_profile_and_keeps_chat_context_and_draft(self):
        page = self.page
        chip = page.locator(".usage-chip")
        picker = page.get_by_role("button", name="Профиль Codex", exact=True)
        editor = page.get_by_role("textbox", name="Сообщение для ассистента")
        log = page.get_by_role("log", name="Переписка")
        expect(chip).to_contain_text("60%")
        expect(log).to_contain_text("Контекст до смены")
        editor.fill("Продолжение")
        self.socket.send(json.dumps({"type": "agent_start", "chatId": "fixture"}))
        expect(picker).to_be_disabled()
        self.socket.send(json.dumps({"type": "session_settled", "chatId": "fixture"}))
        expect(picker).to_be_enabled()
        self.assertFalse(any(r["type"] == "gui_codex_profiles" for r in self.requests))
        self.assertEqual(self.usage_queries, [{"provider": ["openai-codex"]}])

        picker.click()
        menu = page.locator(".profile-menu")
        expect(menu).to_contain_text("выбранный аккаунт увидит контекст")
        active = menu.locator('[aria-pressed="true"]')
        expect(active).to_be_disabled()
        expect(active).to_contain_text("fixture@example.test")
        expect(active).to_contain_text("60%")
        other = menu.get_by_role("button", name=re.compile(self.profile))
        expect(other).to_contain_text("second@example.test")
        expect(other).to_contain_text("35%")
        other.click()
        expect(menu).not_to_be_visible()
        expect(chip).to_contain_text("35%")
        expect(picker).to_have_attribute("title", re.compile(self.profile))
        expect(page.locator(".tab-label")).to_have_count(1)
        expect(page.locator(".tab.active .tab-label")).to_have_attribute("title", "Fixture · " + self.profile)
        expect(log).to_contain_text("Контекст до смены")
        expect(editor).to_have_value("Продолжение")
        switch, = [r for r in self.requests if r["type"] == "gui_switch_profile"]
        self.assertEqual((switch["chatId"], switch["expectedSessionId"], switch["expectedProfile"], switch["profile"]),
                         ("fixture", "fixture-session", "", self.profile))
        self.assertFalse(any(r["type"] in ("gui_create", "gui_codex_login", "login", "logout", "prompt") for r in self.requests))

        chip.click()
        dialog = page.get_by_role("dialog", name="Провайдеры и аккаунты")
        expect(dialog).to_contain_text(self.profile)
        codex = dialog.locator(".provider-row").filter(has_text="openai-codex")
        codex.get_by_role("button", name="Аккаунты", exact=True).click()
        expect(codex.get_by_text("35%", exact=True)).to_be_visible()
        self.assertEqual(self.usage_queries, [{"provider": ["openai-codex"]},
                                             {"provider": ["openai-codex"], "profile": [self.profile]}])
        # An external switch must discard the previous account controls, even in the same session.
        self.snapshot(activeProfile="")
        expect(dialog).not_to_be_visible()
        expect(chip).to_contain_text("60%")

    def test_inherited_and_original_profiles_are_available_without_a_catalog_entry(self):
        page = self.page
        picker = page.get_by_role("button", name="Профиль Codex", exact=True)
        chip = page.locator(".usage-chip")
        expect(chip).to_contain_text("60%")
        self.profiles = []
        self.snapshot(profile=self.profile, status="starting")
        expect(picker).to_be_disabled()
        self.snapshot(status="ready")
        expect(chip).to_contain_text("35%")
        picker.click()
        page.locator(".profile-option", has_text="OMP").click()
        expect(chip).to_contain_text("60%")
        picker.click()
        page.locator(".profile-option", has_text=self.profile).click()
        expect(chip).to_contain_text("35%")
        self.assertEqual([(r["expectedProfile"], r["profile"]) for r in self.requests if r["type"] == "gui_switch_profile"],
                         [(self.profile, ""), ("", self.profile)])

    def test_existing_profile_is_reopened_without_login(self):
        page = self.page
        page.get_by_role("button", name="Новая вкладка").click()
        dialog = page.get_by_role("dialog", name="Новый чат")
        dialog.get_by_role("combobox", name="Авторизация").select_option(self.profile)
        dialog.get_by_role("button", name="Создать чат").click()
        expect(page.locator(".usage-chip")).to_contain_text("35%")
        self.assertEqual([r["launch"]["profile"] for r in self.requests if r["type"] == "gui_create"], [self.profile])
        self.assertFalse(any(r["type"] in ("gui_codex_login", "login", "logout") for r in self.requests))

    def test_new_login_does_not_send_the_current_profile(self):
        page = self.page
        page.get_by_role("button", name="Новая вкладка").click()
        dialog = page.get_by_role("dialog", name="Новый чат")
        dialog.get_by_role("combobox", name="Авторизация").select_option(label="Новый вход Codex в отдельном профиле")
        dialog.get_by_role("button", name="Войти в Codex").click()
        browser = page.get_by_role("dialog", name="Вход в Codex")
        expect(browser.get_by_role("link", name="Открыть в браузере")).to_have_attribute("href", "http://localhost:1455/launch")
        expect(browser.get_by_role("textbox", name="Ссылка для входа")).to_have_value("http://localhost:1455/launch")
        expect(browser.get_by_role("button", name="Скопировать ссылку")).to_be_enabled()
        expect(page.locator(".usage-chip")).to_have_count(0)
        self.socket.send(json.dumps({"type": "gui_snapshot", "chatId": "isolated", "snapshot": {
            "info": {"id": "isolated", "profile": self.profile, "sessionId": "new-session", "status": "ready", "cwd": ".", "approval": "always-ask"},
            "transcript": [], "tools": {}, "subagents": {}, "dialogs": [], "widgets": {}, "statuses": {}, "commands": []}}))
        expect(browser).to_have_count(0)
        expect(page.locator(".usage-chip")).to_contain_text("35%")
        request, = [r for r in self.requests if r["type"] == "gui_codex_login"]
        self.assertEqual(request["providerId"], "openai-codex")
        self.assertNotIn("chatId", request)
        self.assertNotIn("profile", request)


if __name__ == "__main__":
    unittest.main()
