// Native MatrixRTC-over-LiveKit call — ported from cinny-wally's
// PersistentCallContainer + LiveKitVideoGrid (our own code, no EC).
//
// Joins the MatrixRTCSession (publishes call.member with multi_sfu + manages
// E2EE keys), fetches an SFU token on our own SFU, subscribes to any remote
// members' SFUs, connects LiveKit, and renders participant tiles with controls.
import { useEffect, useMemo, useRef, useState } from 'react';
import { ConnectionState, Room, RoomEvent, Track, type Participant, type RemoteParticipant } from 'livekit-client';
import { MatrixRTCSessionEvent } from 'matrix-js-sdk/lib/matrixrtc/MatrixRTCSession.js';
import type { MatrixSource } from './sources/matrix';
import { useLiveKitRoom } from './useLiveKitRoom';
import { MatrixKeyProvider } from './MatrixKeyProvider';
import {
  fetchSfuToken,
  discoverOwnFoci,
  resolveOwnServiceUrl,
  resolveRemoteServiceUrls,
  fociPreferredFor,
} from './sfu';
import { buildCallUrl, getSfuServiceUrl } from './call';

interface RemoteSfuEntry {
  serviceUrl: string;
  room: Room;
  worker: Worker | null;
}

export function CallView({ matrix, roomId, roomName, onClose }: {
  matrix: MatrixSource;
  roomId: string;
  roomName: string;
  onClose: () => void;
}) {
  const mx = matrix.getClient();
  const [creds, setCreds] = useState<{ url: string; jwt: string } | null>(null);
  const [ownFoci, setOwnFoci] = useState<Awaited<ReturnType<typeof discoverOwnFoci>> | null>(null);
  const [ownServiceUrl, setOwnServiceUrl] = useState<string>('');
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [remoteSfuParticipants, setRemoteSfuParticipants] = useState<RemoteParticipant[]>([]);
  // Fresh MatrixKeyProvider per roomId so keys from a previous call never replay
  // into a new call session.
  const keyProvider = useMemo(() => new MatrixKeyProvider(), [roomId]);
  const isEncrypted = !!mx?.getRoom(roomId)?.hasEncryptionStateEvent?.();
  const rtcSessionRef = useRef<ReturnType<NonNullable<typeof mx>['matrixRTC']['getRoomSession']> | null>(null);

  // Reset call state whenever roomId changes.
  useEffect(() => {
    setCreds(null);
    setOwnFoci(null);
    setOwnServiceUrl('');
    setTokenError(null);
    setRemoteSfuParticipants([]);
  }, [roomId]);

  // Suppress the incoming-call prompt for the room we're actively in.
  useEffect(() => {
    matrix.setActiveCallRoom(roomId);
    return () => matrix.setActiveCallRoom(null);
  }, [matrix, roomId]);

  // 1) Discover own homeserver's SFU (.well-known rtc_foci, else manual fallback),
  // then fetch our publish LiveKit token from OUR own SFU (multi_sfu).
  useEffect(() => {
    if (!mx) { setTokenError('Not signed in'); return; }
    let cancelled = false;
    (async () => {
      const discovered = await discoverOwnFoci(mx);
      if (cancelled) return;
      setOwnFoci(discovered);
      const manualFallback = getSfuServiceUrl();
      const serviceUrl = resolveOwnServiceUrl(discovered, manualFallback);
      if (!serviceUrl) {
        setTokenError('No LiveKit SFU found. Your homeserver doesn’t advertise one (.well-known rtc_foci) — set the lk-jwt-service URL in Settings → Call SFU.');
        return;
      }
      setOwnServiceUrl(serviceUrl);
      const trustedUrls = [
        ...discovered.map((f) => f.livekit_service_url).filter((u): u is string => !!u),
        ...(manualFallback ? [manualFallback] : []),
      ];
      try {
        const r = await fetchSfuToken(mx, serviceUrl, roomId, trustedUrls);
        if (!cancelled) setCreds(r);
      } catch (e) {
        if (!cancelled) setTokenError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [mx, roomId]);

  // 2) Join the MatrixRTC session AFTER ownFoci has been discovered (never
  // publishing foci_preferred: []), advertising multi_sfu.
  useEffect(() => {
    if (!mx || ownFoci === null) return;
    const room = mx.getRoom(roomId);
    if (!room) return;
    const rtc = mx.matrixRTC.getRoomSession(room);
    rtcSessionRef.current = rtc;
    const onKey = (key: Uint8Array, keyIndex: number, participantId: string) => {
      void keyProvider.setEncryptionKey(key, keyIndex, participantId);
    };
    if (isEncrypted) rtc.on(MatrixRTCSessionEvent.EncryptionKeyChanged, onKey);
    rtc.joinRoomSession(
      fociPreferredFor(roomId, ownFoci, getSfuServiceUrl()),
      { type: 'livekit', focus_selection: 'multi_sfu' } as never,
      { manageMediaKeys: isEncrypted, useExperimentalToDeviceTransport: true } as never,
    );
    if (isEncrypted) rtc.reemitEncryptionKeys?.();
    return () => {
      if (isEncrypted) rtc.off(MatrixRTCSessionEvent.EncryptionKeyChanged, onKey);
      rtcSessionRef.current = null;
      void rtc.leaveRoomSession();
    };
  }, [mx, roomId, ownFoci, isEncrypted, keyProvider]);

  // 3) Connect LiveKit on our own SFU.
  const lk = useLiveKitRoom({
    url: creds?.url ?? '',
    token: creds?.jwt ?? '',
    connect: !!creds,
    initialAudio: false,
    initialVideo: false,
    e2eeKeyProvider: isEncrypted ? keyProvider : undefined,
    onDisconnected: onClose,
  });

  // Re-emit encryption keys once LiveKit connects so late joiners receive them.
  useEffect(() => {
    if (lk.connectionState === ConnectionState.Connected && isEncrypted) {
      rtcSessionRef.current?.reemitEncryptionKeys?.();
    }
  }, [lk.connectionState, isEncrypted]);

  // 4) Subscribe-only connections to federated members' remote SFUs (multi_sfu).
  useEffect(() => {
    if (!mx || !creds || !ownServiceUrl) {
      setRemoteSfuParticipants([]);
      return;
    }
    const room = mx.getRoom(roomId);
    if (!room) return;
    const rtc = mx.matrixRTC.getRoomSession(room);
    let disposed = false;
    const entries = new Map<string, RemoteSfuEntry>();
    const pending = new Set<string>();

    const publishMerged = () => {
      if (disposed) return;
      const list: RemoteParticipant[] = [];
      for (const e of entries.values()) {
        list.push(...Array.from(e.room.remoteParticipants.values()));
      }
      setRemoteSfuParticipants(list);
    };

    const syncRemoteSfus = () => {
      if (disposed) return;
      const wanted = new Set(resolveRemoteServiceUrls(mx, roomId, ownServiceUrl));
      // Tear down SFUs no longer needed
      for (const [url, entry] of entries) {
        if (!wanted.has(url)) {
          entries.delete(url);
          try { void entry.room.disconnect(); } catch { /* ignore */ }
          try { entry.worker?.terminate(); } catch { /* ignore */ }
        }
      }
      publishMerged();
      // Connect newly observed remote SFUs
      for (const serviceUrl of wanted) {
        if (entries.has(serviceUrl) || pending.has(serviceUrl)) continue;
        pending.add(serviceUrl);
        (async () => {
          let worker: Worker | null = null;
          let lkRoom: Room | null = null;
          try {
            const tok = await fetchSfuToken(mx, serviceUrl, roomId);
            if (disposed) return;
            const opts: ConstructorParameters<typeof Room>[0] = { adaptiveStream: true, dynacast: true };
            if (isEncrypted) {
              worker = new Worker(new URL('livekit-client/e2ee-worker', import.meta.url), { type: 'module' });
              opts.e2ee = { keyProvider, worker };
            }
            lkRoom = new Room(opts);
            if (isEncrypted) await lkRoom.setE2EEEnabled(true);
            lkRoom.on(RoomEvent.ParticipantConnected, publishMerged);
            lkRoom.on(RoomEvent.ParticipantDisconnected, publishMerged);
            lkRoom.on(RoomEvent.TrackSubscribed, publishMerged);
            lkRoom.on(RoomEvent.TrackUnsubscribed, publishMerged);
            lkRoom.on(RoomEvent.TrackMuted, publishMerged);
            lkRoom.on(RoomEvent.TrackUnmuted, publishMerged);
            await lkRoom.connect(tok.url, tok.jwt);
            if (disposed) {
              try { void lkRoom.disconnect(); } catch { /* ignore */ }
              try { worker?.terminate(); } catch { /* ignore */ }
              return;
            }
            entries.set(serviceUrl, { serviceUrl, room: lkRoom, worker });
            publishMerged();
          } catch {
            try { void lkRoom?.disconnect(); } catch { /* ignore */ }
            try { worker?.terminate(); } catch { /* ignore */ }
          } finally {
            pending.delete(serviceUrl);
          }
        })();
      }
    };

    syncRemoteSfus();
    rtc.on(MatrixRTCSessionEvent.MembershipsChanged, syncRemoteSfus);
    return () => {
      disposed = true;
      rtc.off(MatrixRTCSessionEvent.MembershipsChanged, syncRemoteSfus);
      for (const entry of entries.values()) {
        try { void entry.room.disconnect(); } catch { /* ignore */ }
        try { entry.worker?.terminate(); } catch { /* ignore */ }
      }
      entries.clear();
      setRemoteSfuParticipants([]);
    };
  }, [mx, roomId, creds, ownServiceUrl, isEncrypted, keyProvider]);

  // Deduplicate participants by identity across our SFU + remote SFUs,
  // preferring a participant entry that actually publishes tracks.
  const tiles = useMemo(() => {
    const byId = new Map<string, Participant>();
    const rank = (p: Participant) => {
      let score = 0;
      for (const pub of p.trackPublications.values()) {
        if (pub.track) score += 1;
      }
      return score;
    };
    const add = (p: Participant) => {
      const key = p.identity || p.sid;
      const existing = byId.get(key);
      if (!existing || rank(p) > rank(existing)) byId.set(key, p);
    };
    if (lk.localParticipant) add(lk.localParticipant);
    for (const p of lk.remoteParticipants) add(p);
    for (const p of remoteSfuParticipants) {
      if (lk.localParticipant && p.identity === lk.localParticipant.identity) continue;
      add(p);
    }
    return [...byId.values()];
  }, [lk.localParticipant, lk.remoteParticipants, remoteSfuParticipants]);

  const hangUp = () => { lk.disconnect(); onClose(); };
  const connecting = !!creds && lk.connectionState !== ConnectionState.Connected;

  return (
    <div className="call-panel" role="dialog" aria-modal="true" aria-label={`Call in ${roomName}`}>
      <header className="call-head">
        <button type="button" className="hamburger" aria-label="Leave call" onClick={hangUp}>
          <span aria-hidden="true" className="material-symbols-outlined" style={{ color: 'var(--md-sys-color-error)' }}>call_end</span>
        </button>
        <div className="call-title">Call · {roomName}</div>
        <span className="call-status">
          {tokenError || lk.error ? 'error' : !creds ? 'getting token…' : connecting ? 'connecting…' : `${tiles.length} in call`}
        </span>
      </header>

      {tokenError ? (
        <div className="call-error">
          <p>Couldn’t start the in-app call.</p>
          <p style={{ color: 'var(--muted)', fontSize: 13 }}>{tokenError}</p>
          <a className="call-fallback-link" href={buildCallUrl(roomId, roomName)} target="_blank" rel="noopener noreferrer">
            <span aria-hidden="true" className="material-symbols-outlined">open_in_new</span>
            Open the call page in a new tab instead
          </a>
        </div>
      ) : (
        <>
          {lk.error && (
            <div className="call-error" role="alert" style={{ padding: '8px 14px', margin: '8px 12px 0', borderRadius: 8 }}>
              <p style={{ margin: 0, fontSize: 13 }}>{lk.error}</p>
            </div>
          )}
          <div className="call-grid" data-count={Math.min(tiles.length, 9)}>
            {tiles.map((p) => <CallTile key={p.identity || p.sid} participant={p} isLocal={p === lk.localParticipant} />)}
            {tiles.length === 0 && <div className="call-empty">{connecting ? 'Connecting…' : 'Waiting for media…'}</div>}
          </div>
        </>
      )}

      <div className="call-controls" role="group" aria-label="Call controls">
        <button type="button" className={`call-btn ${lk.isMicEnabled ? 'on' : ''}`} aria-pressed={lk.isMicEnabled} aria-label={lk.isMicEnabled ? 'Mute microphone' : 'Unmute microphone'} onClick={() => void lk.toggleMicrophone()}>
          <span aria-hidden="true" className="material-symbols-outlined">{lk.isMicEnabled ? 'mic' : 'mic_off'}</span>
        </button>
        <button type="button" className={`call-btn ${lk.isCamEnabled ? 'on' : ''}`} aria-pressed={lk.isCamEnabled} aria-label={lk.isCamEnabled ? 'Turn camera off' : 'Turn camera on'} onClick={() => void lk.toggleCamera()}>
          <span aria-hidden="true" className="material-symbols-outlined">{lk.isCamEnabled ? 'videocam' : 'videocam_off'}</span>
        </button>
        <button type="button" className={`call-btn ${lk.isScreenShareEnabled ? 'on' : ''}`} aria-pressed={lk.isScreenShareEnabled} aria-label="Share screen" onClick={() => void lk.toggleScreenShare()}>
          <span aria-hidden="true" className="material-symbols-outlined">screen_share</span>
        </button>
        <button type="button" className="call-btn end" aria-label="Leave call" onClick={hangUp}>
          <span aria-hidden="true" className="material-symbols-outlined">call_end</span>
        </button>
      </div>
    </div>
  );
}

function CallTile({ participant, isLocal }: { participant: Participant; isLocal: boolean }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  // Prefer active screen share over camera (even when camera is muted/off).
  const screenPub = participant.getTrackPublication(Track.Source.ScreenShare);
  const camPub = participant.getTrackPublication(Track.Source.Camera);
  const videoTrack = (screenPub?.track && !screenPub.isMuted)
    ? screenPub.track
    : (camPub?.track && !camPub.isMuted ? camPub.track : undefined);
  const micTrack = isLocal ? undefined : participant.getTrackPublication(Track.Source.Microphone)?.track;

  useEffect(() => {
    const v = videoRef.current;
    if (!videoTrack || !v) return;
    videoTrack.attach(v);
    return () => { videoTrack.detach(v); };
  }, [videoTrack]);

  useEffect(() => {
    const a = audioRef.current;
    if (isLocal || !micTrack || !a) return;
    micTrack.attach(a);
    return () => { micTrack.detach(a); };
  }, [micTrack, isLocal]);

  const videoOn = !!videoTrack;
  const isScreen = !!(screenPub?.track && !screenPub.isMuted);
  return (
    <div className="call-tile">
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted={isLocal}
        style={{ display: videoOn ? 'block' : 'none', objectFit: isScreen ? 'contain' : 'cover' }}
      />
      {!videoOn && <div className="call-tile-avatar">{(participant.name || participant.identity || '?').slice(0, 1).toUpperCase()}</div>}
      {!isLocal && <audio ref={audioRef} autoPlay />}
      <div className="call-tile-name">
        {!participant.isMicrophoneEnabled && <span aria-hidden="true" className="material-symbols-outlined" style={{ fontSize: 14 }}>mic_off</span>}
        {participant.name || participant.identity}{isLocal ? ' (you)' : ''}
      </div>
    </div>
  );
}
