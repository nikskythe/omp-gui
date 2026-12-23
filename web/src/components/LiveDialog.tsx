import { useCallback, useEffect, useRef, useState } from 'react';
import { Mic, MicOff, Phone, PhoneOff } from 'lucide-react';
import type { ChatSnapshot, LivePhase } from '../../../server/types';
import { useWorkspace } from '../state';
import { Dialog } from './ApprovalDialog';

const phaseLabels: Record<LivePhase, string> = {
  connecting: 'Подключение…', listening: 'Слушаю', working: 'Думает', speaking: 'Говорит', muted: 'Микрофон выключен', error: 'Ошибка',
};

interface VoiceCall {
  media?: MediaStream;
  peer?: RTCPeerConnection;
  signaled: boolean;
}

export function LiveDialog({ chat, onClose }: { chat: ChatSnapshot; onClose(): void }) {
  const { rpc, connected, capture } = useWorkspace();
  const id = chat.info.id;
  const [status, setStatus] = useState<'idle' | 'connecting' | 'live' | 'stopping' | 'error'>('idle');
  const [voice, setVoice] = useState('');
  const [muted, setMuted] = useState(false);
  const [changingMute, setChangingMute] = useState(false);
  const [error, setError] = useState('');
  const call = useRef<VoiceCall | undefined>(undefined);
  const remote = useRef<HTMLAudioElement>(null);
  const live = chat.live;
  const phase: LivePhase = live?.phase ?? (status === 'live' ? 'listening' : 'connecting');
  const lines = live?.transcript ?? [];
  const ready = connected && chat.info.status === 'ready';

  const release = useCallback(() => {
    const current = call.current;
    if (!current) return false;
    call.current = undefined;
    current.media?.getTracks().forEach((track) => track.stop());
    current.peer?.close();
    if (remote.current) remote.current.srcObject = null;
    return current.signaled;
  }, []);
  const stopRemote = useCallback(() => rpc.request('live_stop', id), [rpc, id]);

  async function stop() {
    const signaled = release();
    setMuted(false);
    setVoice('');
    setStatus(signaled ? 'stopping' : 'idle');
    if (!signaled) return;
    try { await stopRemote(); setStatus('idle'); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); setStatus('error'); }
  }

  async function start() {
    if (call.current || !ready) return;
    const current: VoiceCall = { signaled: false };
    call.current = current;
    setStatus('connecting');
    setMuted(false);
    setVoice('');
    setError('');
    try {
      const media = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (call.current !== current) { media.getTracks().forEach((track) => track.stop()); return; }
      current.media = media;
      const connection = new RTCPeerConnection();
      current.peer = connection;
      connection.addTrack(media.getAudioTracks()[0], media);
      connection.createDataChannel('oai-events');
      connection.ontrack = ({ streams, track }) => {
        if (remote.current && call.current === current) {
          remote.current.srcObject = streams[0] ?? new MediaStream([track]);
          void remote.current.play().catch(capture);
        }
      };
      connection.onconnectionstatechange = () => {
        if (call.current !== current || !['failed', 'closed'].includes(connection.connectionState)) return;
        const signaled = release();
        setError('Голосовое соединение прервано.');
        setStatus('error');
        if (signaled) void stopRemote().catch(capture);
      };
      await connection.setLocalDescription(await connection.createOffer());
      if (call.current !== current) return;
      if (connection.iceGatheringState !== 'complete') {
        await new Promise<void>((resolve) => {
          function finish() {
            window.clearTimeout(timer);
            connection.removeEventListener('icegatheringstatechange', onIce);
            resolve();
          }
          function onIce() {
            if (connection.iceGatheringState === 'complete') finish();
          }
          const timer = window.setTimeout(finish, 3000);
          connection.addEventListener('icegatheringstatechange', onIce);
        });
      }
      if (call.current !== current) return;
      current.signaled = true;
      const answer = await rpc.request<{ voice: string; sdpAnswer: string }>('live_connect', id, { sdpOffer: connection.localDescription?.sdp }, 65_000);
      if (call.current !== current) return;
      await connection.setRemoteDescription({ type: 'answer', sdp: answer.sdpAnswer });
      if (call.current !== current) return;
      setVoice(answer.voice);
      setStatus('live');
    } catch (cause) {
      if (call.current !== current) return;
      const signaled = release();
      setError(cause instanceof Error ? cause.message : String(cause));
      setStatus('error');
      if (signaled) void stopRemote().catch(capture);
    }
  }

  async function toggleMute() {
    const current = call.current;
    if (!current || changingMute) return;
    const next = !muted;
    setChangingMute(true);
    if (next) {
      current.media?.getAudioTracks().forEach((track) => { track.enabled = false; });
      setMuted(true);
    }
    try {
      await rpc.request('live_mute', id, { muted: next });
      if (!next && call.current === current) {
        current.media?.getAudioTracks().forEach((track) => { track.enabled = true; });
        setMuted(false);
      }
    } catch (cause) { capture(cause); }
    finally { setChangingMute(false); }
  }

  useEffect(() => () => { if (release()) void stopRemote().catch(capture); }, [release, stopRemote, capture]);
  useEffect(() => {
    if (ready || !call.current) return;
    release();
    setError('Соединение с OMP прервано.');
    setStatus('error');
  }, [ready, release]);
  useEffect(() => {
    if (!live?.end || !call.current?.signaled) return;
    release();
    setMuted(false);
    setVoice('');
    setError(live.end.error ?? '');
    setStatus(live.end.error ? 'error' : 'idle');
  }, [live?.end, release]);

  return <Dialog title="Голосовой звонок" icon={<Phone size={19} />} onClose={onClose}>
    <div className="live-dialog">
      <audio ref={remote} autoPlay />
      <div className="live-status">
        <span className={'live-phase' + (status === 'live' ? ' on' : '')} role="status">
          {status === 'idle' ? 'Звонок не начат' : status === 'error' ? 'Ошибка' : status === 'stopping' ? 'Завершение…' : phaseLabels[phase]}
        </span>
        {voice && <span className="muted">голос: {voice}</span>}
      </div>
      {error && <p className="error-text" role="alert">{error}</p>}
      {lines.length > 0 && <div className="live-transcript">
        {lines.slice(-8).map((line, index) => <p key={index} className={line.role}><span>{line.role === 'user' ? 'Вы' : 'Relay'}:</span> {line.text}</p>)}
      </div>}
      <div className="dialog-actions">
        {status === 'live' && <button className="outline" disabled={changingMute} onClick={() => void toggleMute()}>
          {muted ? <MicOff size={15} /> : <Mic size={15} />} {muted ? 'Включить микрофон' : 'Выключить микрофон'}
        </button>}
        {status === 'connecting' || status === 'live' ?
          <button className="outline" onClick={() => void stop()}><PhoneOff size={15} /> Завершить</button>
          : <button className="primary" disabled={!ready || status === 'stopping'} onClick={() => void start()}>Позвонить</button>}
        <button className="outline" onClick={onClose}>Закрыть</button>
      </div>
    </div>
  </Dialog>;
}
