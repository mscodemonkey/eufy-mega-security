/**
 * Exercises the experimental connection against local synthetic signalling and
 * real WebRTC peers. Each test owns and closes its sockets and peers, and never
 * contacts Eufy or claims physical NVR behaviour.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { zstdCompressSync } from 'node:zlib';
import { GatewayState } from '../src/domain/gateway-state.js';
import { LiveStreamManager } from '../src/stream/live-stream-manager.js';
import WebSocket, { WebSocketServer } from 'ws';
import { RTCPeerConnection, RTCSessionDescription } from 'werift';
import { NvrRtcSession, type NvrTimings } from '../src/stream/nvr-rtc-session.js';
import { nvrApplication, nvrHeartbeat, nvrPackets, NvrTrialError } from '../src/stream/nvr-protocol.js';
import { NvrPtcsReassembler } from '../src/stream/nvr-ptcs-reassembly.js';

function application(command: number, segment: number, body: Buffer): Buffer {
  const frame = Buffer.alloc(16 + body.length);
  frame.write('XZYH'); frame.writeUInt16LE(command, 4); frame.writeUInt32LE(body.length, 6);
  frame[11] = segment; frame[12] = 255; frame[15] = 2; body.copy(frame, 16);
  return frame;
}

function receivePackets(frame: Buffer, sequence: number, channel: number): Buffer[] {
  const wire = zstdCompressSync(frame);
  const count = Math.ceil(wire.length / 1000);
  return Array.from({ length: count }, (_, index) => {
    const length = Math.min(1000, wire.length - index * 1000);
    const packet = Buffer.alloc(28 + length);
    packet.write('PTCS'); packet[4] = 3; packet[5] = channel;
    packet.writeUInt16LE(sequence, 6); packet.writeUInt32LE(77, 8);
    packet.writeUInt32LE(wire.length, 12); packet.writeUInt16LE(index, 16);
    packet.writeUInt16LE(0x4800 | (index === count - 1 ? 0x0400 : 0) | length, 18);
    Buffer.from('receive!').copy(packet, 20); wire.copy(packet, 28, index * 1000, index * 1000 + length);
    return packet;
  });
}

function keyframePackets(frame: Buffer, sequence: number): Buffer[] {
  const count = Math.ceil(frame.length / 800);
  return Array.from({ length: count }, (_, index) => {
    const data = frame.subarray(index * 800, (index + 1) * 800), packet = Buffer.alloc(28 + data.length);
    packet.write('PTCS'); packet[4] = 3; packet[5] = 5;
    packet.writeUInt16LE(sequence, 6); packet.writeUInt32LE(77, 8);
    packet.writeUInt32LE(frame.length, 12); packet.writeUInt16LE(index, 16);
    packet.writeUInt16LE(0x6000 | (index === count - 1 ? 0x0400 : 0) | data.length, 18);
    data.copy(packet, 28); return packet;
  });
}

for (const scenario of ['repaired-gap', 'missing-gap', 'missing-video-gap', 'full-queue', 'start-no-ack-recording', 'start-late-video', 'start-s1-late-video', 'start-s1-empty', 'start-s1-receipt-diagnostic', 'start-s1-cancel-no-ack', 'start-s1-negative-ack', 'start-s1-wrong-type', 'start-s1-other-view', 'start-s1-stale-no-ack', 'start-s1-ack-empty', 'start-s1-after-deadline', 'start-stale-no-ack', 'start-no-ack-h264', 'start-no-ack-h265', 'start-parameters-only', 'start-empty', 'start-negative-ack', 'start-cancel-no-ack', 'observer', 'observer-signalling-close', 'continuous-modes', 'continuous-parameters', 'continuous-h265', 'continuous-controls', 'continuous-video', 'continuous-signalling-close', 'continuous-stall', 'continuous-heartbeat', 'continuous-gap', 'continuous-cancel', 'live-zero-identity', 'live-abort', 'live-read-close', 'live-lifetime', 'live-encode-failure', 'live-pan-child', 'live-pan-ackonly', 'live-pan-receiptonly', 'live-pan-nonzero', 'live-tracking', 'live-badcontrol', 'live-budget', 'live-controls', 'live-malformed-read', 'live-oversized-read', 'h264', 'inventory-repeat', 'h265', 'sequence-gap', 'legacy-first-lens', 'power', 'power-noop', 'power-cancel', 'guard', 'legacy-zero-segment', 'power-unordered', 'power-undefined', 'history-read', 'history-refused', 'history-cancel', 'state-read', 'state-bad-ack-padding', 'state-cancel', 'state-uncorrelated-push', 'state-uncorrelated-error', 'state-matching-error', 'state-uncorrelated-cancel', 'state-uncorrelated-timeout', 'zero-segment-lifecycle', 'identity', 'wrong-channel', 'wrong-type', 'fingerprint', 'unknown-channel', 'cancel-start', 'framing-flags', 'heartbeat-changed', 'heartbeat-short', 'heartbeat-long'] as const) test(`real peers exercise ${scenario} with bounded cleanup`, { timeout: 45000 }, async context => {
  const s1Grace = scenario.startsWith('start-s1-');
  const cameraType = s1Grace && scenario !== 'start-s1-wrong-type' ? 89 : scenario === 'legacy-first-lens' ? 14 : 301;
  let mediaRequested = false;
  const codec = scenario === 'h265' || scenario === 'sequence-gap' || scenario === 'continuous-h265' || scenario === 'start-no-ack-h265' ? 'h265' : 'h264';
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, 'listening');
  const address = server.address(); assert.equal(typeof address, 'object');
  const peer = new RTCPeerConnection({ iceServers: [], iceUseIpv6: false });
  peer.createDataChannel('synthetic-offer', scenario === 'unknown-channel' ? {} : { negotiated: true, id: 12 });
  const offer = await peer.createOffer(); await peer.setLocalDescription(offer);
  const generated = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10', '-t', '2', '-c:v', codec === 'h264' ? 'libx264' : 'libx265', '-preset', 'ultrafast', '-g', '10', '-f', codec === 'h264' ? 'h264' : 'hevc', 'pipe:1'], { maxBuffer: 4 * 1024 * 1024 });
  assert.equal(generated.status, 0, generated.stderr.toString());
  const commands: number[] = [], receiver = new NvrPtcsReassembler();
  const scheduled: { delay: number; fire: () => void }[] = [];
  if (scenario.startsWith('continuous-') || scenario.startsWith('observer') || s1Grace) {
    const schedule = globalThis.setTimeout;
    context.mock.method(globalThis, 'setTimeout', ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const handle = schedule(callback, delay, ...args);
      if (delay === 45_000 || delay === 75_000 || delay === 120_000
        || s1Grace && mediaRequested && delay !== undefined && delay >= 14_000 && delay <= 20_000) {
        scheduled.push({ delay, fire: () => { clearTimeout(handle); callback(...args); } });
      }
      return handle;
    }) as typeof setTimeout);
  }
  let sendHeartbeat = (): void => {};
  let sendMode = (_value: number, _channel = 2, _response = 0, _length = 8): void => {};
  const modes: ({ mode: number | null } | null)[] = [];

  let powerValue = 0, guardReadVariant = 0;
  let cancelPower = (): void => {};
  let sequence = 0, videoSequence = 0, socket: WebSocket | undefined, sendVideo: NodeJS.Timeout | undefined;
  peer.onDataChannel.subscribe(channel => {
    if (channel.label !== 'WebrtcDataChannel') return;
    sendHeartbeat = () => channel.send(nvrHeartbeat());
    const modeSequences = new Map<number, number>();
    sendMode = (value, transportChannel = 2, response = 0, length = 8) => {
      const frame = application(1151, 0, Buffer.alloc(length));
      frame[14] = response; frame.writeInt32LE(value, 16);
      const sequence = modeSequences.get(transportChannel) ?? 0;
      modeSequences.set(transportChannel, sequence + 1);
      for (const packet of receivePackets(frame, sequence, transportChannel)) channel.send(packet);
    };
    channel.onmessage = event => {
      if (Buffer.isBuffer(event.data) && event.data.equals(nvrHeartbeat())) {
        if (scenario === 'h265') for (let index = 0; index < 40; index++) channel.send(event.data);
        return;
      }
      if (!Buffer.isBuffer(event.data) || event.data[4] !== 3) return;
      const assembled = receiver.push(event.data, Math.floor(performance.now()));
      if (assembled.status !== 'complete') return;
      const request = nvrApplication(assembled.frame), body = JSON.parse(request.payload.toString());
      commands.push(body.cmd);

      // The NVR has just ended a call: it answered this one but leaves the first camera list unanswered.
      if (scenario === 'inventory-repeat' && body.cmd === 9100 && commands.length === 1) return;
      if ((scenario.startsWith('live-') || scenario === 'continuous-controls') && [6030, 6203, 1277, 2730, 6016].includes(body.cmd)) {
        assert.equal(request.channel, 3); assert.ok(request.segment > 0);
        if (body.cmd === 6016) {
          assert.equal(request.command, 1700); assert.equal(body.commandType, 6016);
          assert.deepEqual(Object.keys(body.data).sort(), ['transaction', 'value']); assert.equal(body.data.value, 1); assert.match(body.data.transaction, /^\d{13}$/);
          for (const command of [1350, 1700]) {
            const receipt = application(command, request.segment, Buffer.alloc(132)); receipt[12] = 3;
            for (const packet of nvrPackets(receipt, sequence++, 1)) channel.send(packet);
          }
          return;
        }
        if (body.cmd === 6030) {
          assert.equal(request.command, 1700); assert.equal(body.data.cmd_type, 1);
          if (scenario === 'live-abort') {
            setTimeout(() => {
              const late = application(1351, request.segment, Buffer.from(JSON.stringify({ cmd: 6030, payload: { limit: -1 } }))); late[12] = 3;
              for (const packet of nvrPackets(late, sequence++, 1)) channel.send(packet);
            }, 100); return;
          }
          if (['live-pan-ackonly', 'live-pan-receiptonly', 'live-pan-nonzero'].includes(scenario)) {
            const receipt = application(1700, request.segment, Buffer.alloc(132)); receipt[12] = 3;
            if (scenario === 'live-pan-nonzero') receipt.writeInt32LE(-1, 16);
            for (const packet of nvrPackets(receipt, sequence++, 1)) channel.send(packet);
            if (scenario === 'live-pan-receiptonly') {
              const late = application(1351, request.segment, Buffer.from(JSON.stringify({ cmd: 6030, payload: { limit: -1 } }))); late[12] = 3;
              for (const packet of nvrPackets(late, sequence++, 1)) channel.send(packet);
            }
            return;
          }
          if (scenario === 'live-badcontrol') {
            const bad = application(1351, request.segment, Buffer.from('{')); bad[12] = 3;
            for (const packet of nvrPackets(bad, sequence++, 1)) channel.send(packet);
            return;
          }
          const wrongAck = application(1700, request.segment, Buffer.alloc(132)); wrongAck[12] = 255; wrongAck.writeInt32LE(-1, 16);
          for (const packet of nvrPackets(wrongAck, sequence++, 1)) channel.send(packet);
          for (const [ch, segment] of [[4, request.segment], [3, 0], [3, request.segment - 1], [scenario === 'live-pan-child' ? 3 : 255, request.segment]]) {
            const data = application(1351, segment!, Buffer.from(JSON.stringify({ cmd: 6030, payload: { limit: -1 } }))); data[12] = ch!;
            for (const packet of nvrPackets(data, sequence++, 1)) channel.send(packet);
          }
        } else {
          const receipt = application(1350, request.segment, Buffer.alloc(132)); receipt[12] = 3;
          for (const packet of nvrPackets(receipt, sequence++, 1)) channel.send(packet);
        }
        return;
      }
      if (body.cmd === 6250) {
        assert.ok(scenario.startsWith('power'));
        assert.equal(request.channel,3); assert.ok(request.segment > 0);
        assert.deepEqual(Object.keys(body).sort(),['account_id','cmd','payload']);
        assert.deepEqual(Object.keys(body.payload),['switch']); assert.ok([0,1].includes(body.payload.switch));
        assert.equal(body.payload.switch, commands.filter(command=>command===6250).length === 1 && scenario !== 'power-noop' ? 1 : 0);
        powerValue=body.payload.switch;
        if(scenario === 'power-cancel' && commands.filter(command=>command===6250).length===1) cancelPower();
        for(const [length,ch,seg] of [[131,3,request.segment],[132,255,request.segment],[132,3,0],[132,3,request.segment-1]]) {
          const wrong=application(1350,seg!,Buffer.alloc(length!,0x55));wrong[12]=ch!;
          for(const packet of nvrPackets(wrong,sequence++,1))channel.send(packet);
        }
        const jsonReceipt=application(1350,request.segment,Buffer.from(JSON.stringify({status:0}).padEnd(132,' ')));jsonReceipt[12]=3;
        for(const packet of nvrPackets(jsonReceipt,sequence++,1))channel.send(packet);
        setTimeout(()=>{
          const receipt=application(1350,request.segment,Buffer.alloc(132,0x55));receipt[12]=3;
          for(const packet of nvrPackets(receipt,sequence++,1))channel.send(packet);
        },20);
        return;
      }
      if (body.cmd === 1306) {
        assert.ok(scenario.startsWith('history-'));
        assert.equal(request.channel, 255);
        assert.equal(request.command, 1350);
        assert.equal(body.account_id, 'synthetic-administrator');
        assert.equal(body.payload.cmd, 10000);
        assert.equal(body.payload.table, 'history_record_info');
        assert.equal(body.payload.payload.start_date, '');
        assert.equal(body.payload.payload.res_unzip, 1);
        const ack = application(1350, request.segment, Buffer.alloc(4)); ack[14] = 1;
        if (scenario === 'history-refused') ack.writeInt32LE(-6001, 16);
        for (const packet of nvrPackets(ack, sequence++, 1)) channel.send(packet);
        if (scenario === 'history-refused') return;
        if (scenario === 'history-cancel') {
          setTimeout(() => controller.abort(), 100);
          return;
        }
        const reply = (transaction: string, data: Record<string, unknown>[]): Buffer =>
          application(1306, 0, Buffer.from(JSON.stringify({ cmd: 10000, table: 'history_record_info', transaction, data })));
        const foreignRow = { device_sn: 'other-camera', start_time: '20261206170000', time_zone: '+1000', trigger_type: 1 };
        for (const packet of nvrPackets(zstdCompressSync(reply('stale', [])), sequence++, 1, 2)) channel.send(packet);
        for (const packet of nvrPackets(zstdCompressSync(reply(body.payload.transaction, [foreignRow, {
          device_sn: 'synthetic-camera', start_time: '20261206150000', time_zone: '+1000', trigger_type: 2,
          thumb_path: '/private/site/location.jpg',
        }])), sequence++, 1, 2)) channel.send(packet);
        return;
      }
      if (body.cmd === 1224) {
        assert.equal(scenario, 'guard'); assert.equal(request.channel, 255); assert.ok(request.segment > 0);
        assert.deepEqual(body, { account_id: 'synthetic-administrator', cmd: 1224, mValue3: 0,
          payload: { mode_type: commands.filter(command => command === 1224).length === 1 ? 1 : 2,
            user_name: 'Synthetic' } });
        const wrong = application(1350, request.segment, Buffer.alloc(132, 0x55)); wrong[12] = 3;
        for (const packet of nvrPackets(wrong, sequence++, 1)) channel.send(packet);
        const receipt = application(1350, request.segment, Buffer.alloc(132, 0x55));
        for (const packet of nvrPackets(receipt, sequence++, 1)) channel.send(packet);
        const effective = application(1151, 0, Buffer.alloc(4));
        effective.writeInt32LE(body.payload.mode_type === 1 ? 1 : 0, 16);
        for (const packet of nvrPackets(effective, sequence++, 1)) channel.send(packet);
        return;
      }
      if (body.cmd === 1103 && (scenario.startsWith('live-') || scenario === 'continuous-controls')) {
        if (scenario === 'live-read-close' && commands.filter(command => command === 1103).length > 1) return;
        const text = scenario === 'live-malformed-read' ? '{' : scenario === 'live-oversized-read' ? ' '.repeat(65537)
          : JSON.stringify({ cmd: 1103, payload: { params: [{ dev_type: 3, param_type: 1277, param_value: 1 }] } });
        for (const packet of nvrPackets(application(1351, request.segment, Buffer.from(text)), sequence++, 1)) channel.send(packet);
        return;
      }
      if (body.cmd === 1103) {
        assert.deepEqual(body.payload.channel_info, { array_size: 2, channel_array: [255, 3] });
        if (scenario === 'guard') {
          const effective = commands.filter(command => command === 1224).length === 1 ? 1 : 0;
          const params: Array<Record<string, number>> = [{ dev_type: 255, param_type: 1151, param_value: effective }];
          if (guardReadVariant === 0) params.push({ ...params[0]! });
          if (guardReadVariant === 1) params.push({ dev_type: 3, param_type: 6250, param_value: 0 }, { dev_type: 3, param_type: 6250, param_value: 0 });
          if (guardReadVariant === 2) params.push({ dev_type: 3.5, channel: 3, param_type: 6250, param_value: 0 });
          guardReadVariant++;
          const result = { cmd: 1103, payload: { params } };
          for (const segment of [0, request.segment - 1]) {
            const stale = application(1351, segment, Buffer.from(JSON.stringify({ cmd: 1103,
              payload: { params: [{ dev_type: 255, param_type: 1151, param_value: 1 }] } })));
            for (const packet of nvrPackets(stale, sequence++, 1)) channel.send(packet);
          }
          const wrongChannel = application(1351, request.segment, Buffer.from(JSON.stringify(result))); wrongChannel[12] = 3;
          for (const packet of nvrPackets(wrongChannel, sequence++, 1)) channel.send(packet);
          for (const packet of nvrPackets(application(1351, request.segment, Buffer.from(JSON.stringify(result))), sequence++, 1)) channel.send(packet);
          return;
        }
        assert.deepEqual(body.payload.channel_info, { array_size: 2, channel_array: [255, 3] });
        if (scenario === 'state-matching-error') {
          const negative = Buffer.alloc(132); negative.writeInt32LE(-1);
          for (const packet of nvrPackets(application(1350, request.segment, negative), sequence++, 1)) channel.send(packet);
          return;
        }
        if (scenario === 'state-uncorrelated-error') {
          const negative = Buffer.alloc(132); negative.writeInt32LE(-1);
          for (const packet of nvrPackets(application(1350, 0, negative), sequence++, 1)) channel.send(packet);
          for (const packet of nvrPackets(application(1351, 0, Buffer.from(JSON.stringify({ cmd: 1103, mIntRet: -1 }))), sequence++, 1)) channel.send(packet);
        }
        if (['state-uncorrelated-push', 'state-uncorrelated-cancel', 'state-uncorrelated-timeout'].includes(scenario)) {
          const unsolicited = application(1351, 0, Buffer.from(JSON.stringify({ cmd: 1103, params: [
            { dev_type: 255, param_type: 1224, param_value: '1' }, { channel: 255, param_type: 1151, param_value: 0 },
            { channel: 3, param_type: 6250, param_value: 'MQ==' },
          ] })));
          for (const packet of nvrPackets(unsolicited, sequence++, 1)) channel.send(packet);
          if (scenario === 'state-uncorrelated-cancel') { setTimeout(() => controller.abort(), 100); return; }
          if (scenario === 'state-uncorrelated-timeout') return;
        }
        const ackBody = Buffer.alloc(132);
        if (scenario === 'state-bad-ack-padding') ackBody[131] = 1;
        const ack = application(1350, request.segment, ackBody);
        for (const packet of nvrPackets(ack, sequence++, 1)) channel.send(packet);
        const wrong = application(1351, request.segment, Buffer.from(JSON.stringify({ cmd: 9100, params: [] })));
        for (const packet of nvrPackets(wrong, sequence++, 1)) channel.send(packet);
        const wrongChannel = application(1351, request.segment, Buffer.from(JSON.stringify({ cmd: 1103, params: [] })));
        wrongChannel[12] = 101;
        for (const packet of nvrPackets(wrongChannel, sequence++, 1)) channel.send(packet);
        if(scenario.startsWith('power')) {
          for(const segment of [0,request.segment-1]) {
            const stale=application(1351,segment,Buffer.from(JSON.stringify({cmd:1103,params:[{channel:3,param_type:6250,param_value:1-powerValue}]})));
            for(const packet of nvrPackets(stale,sequence++,1))channel.send(packet);
          }
        }
        if (scenario === 'state-cancel') { controller.abort(); return; }
        setTimeout(() => {
          const data = application(1351, request.segment, Buffer.from(JSON.stringify({ cmd: 1103, params: [
            { dev_type: 255, param_type: 1224, param_value: '2' }, { channel: 255, param_type: 1151, param_value: 1 },
            { channel: 3, param_type: 6250, param_value: Buffer.from(String(powerValue)).toString('base64') },
          ] })));
          for (const packet of nvrPackets(data, sequence++, 1)) channel.send(packet);
        }, 20);
        return;
      }
      const replySegment = scenario === 'zero-segment-lifecycle' ? 0 : request.segment;
      const response = body.cmd === 9100
        ? application(1351, replySegment, Buffer.from(JSON.stringify({ cmd: 9100,
          payload: { dev_list: [{ sn: scenario === 'identity' ? 'synthetic-other' : 'synthetic-camera', ch: scenario === 'wrong-channel' ? 4 : 3, dev_type: scenario === 'wrong-type' ? 302 : cameraType }] } })))
        : application(1350, replySegment, Buffer.alloc(4));
      if (scenario === 'legacy-zero-segment' || scenario === 'live-zero-identity' && commands.filter(command => command === 9100).length > 1) response[11] = 0;
      if ((scenario === 'state-read' || scenario === 'state-bad-ack-padding') && body.cmd === 9100) response[10] = 1;
      const responsePackets = (scenario === 'state-read' || scenario === 'state-bad-ack-padding') && body.cmd === 9100
        ? receivePackets(response, sequence, 1)
        : nvrPackets(response, sequence, 1);
      if (scenario === 'framing-flags' && body.cmd === 9100) {
        const malformed = responsePackets[0]!;
        malformed.writeUInt16LE(malformed.readUInt16LE(18) | 0x8000, 18);
        for (let index = 0; index < 32; index++) channel.send(malformed);
        return;
      }
      if (scenario.startsWith('heartbeat-') && body.cmd === 9100) {
        let malformed = nvrHeartbeat();
        if (scenario === 'heartbeat-changed') malformed[35] = 3;
        else if (scenario === 'heartbeat-short') malformed = malformed.subarray(0, 27);
        else malformed = Buffer.concat([malformed, Buffer.from([0])]);
        for (let index = 0; index < 32; index++) channel.send(malformed);
        return;
      }
      if (!scenario.startsWith('start-') || body.cmd !== 1003 || scenario === 'start-s1-ack-empty') {
        sequence++;
        for (const packet of responsePackets) channel.send(packet);
      }
      if (body.cmd === 1003) {
        mediaRequested = true;
        if (scenario === 'start-s1-receipt-diagnostic') {
          const wrongChannel = application(1350, request.segment, Buffer.alloc(4)); wrongChannel[12] = 4;
          const frames = [wrongChannel, application(1350, request.segment + 1, Buffer.alloc(4)),
            application(1306, 0, Buffer.alloc(4)),
            application(1351, 0, Buffer.from(JSON.stringify({ cmd: 9100 })))];
          for (const frame of frames) for (const packet of nvrPackets(frame, sequence++, 1)) channel.send(packet);
          return;
        }
        if (scenario === 'start-empty' || scenario === 'start-s1-empty' || scenario === 'start-s1-ack-empty') return;
        if (scenario === 'start-s1-cancel-no-ack') { setTimeout(() => controller.abort(), 5500); return; }
        if (scenario === 'start-s1-stale-no-ack') setTimeout(() => { current = false; }, 5500);
        if (scenario === 'start-negative-ack' || scenario === 'start-s1-negative-ack') setTimeout(() => {
          const rejection = application(1350, request.segment, Buffer.alloc(4));
          rejection.writeInt32LE(-1, 16);
          for (const packet of nvrPackets(rejection, sequence++, 1)) channel.send(packet);
        }, 350);
        if (scenario === 'start-cancel-no-ack') setTimeout(() => controller.abort(), 350);
        if (scenario === 'start-stale-no-ack') setTimeout(() => { current = false; }, 350);
        assert.equal(body.payload.chn_list[0].sensor, scenario === 'legacy-first-lens' || s1Grace && cameraType === 89 && scenario !== 'start-s1-other-view' ? 0 : 1);
        const videoRequestedAt = performance.now();
        sendVideo = setInterval(() => {
        if (scenario === 'start-late-video' && performance.now() - videoRequestedAt < 4500) return;
        if (['start-s1-late-video', 'start-s1-wrong-type', 'start-s1-other-view', 'start-s1-stale-no-ack', 'start-s1-after-deadline'].includes(scenario)
          && performance.now() - videoRequestedAt < 6500) return;
        if ((scenario === 'sequence-gap' || scenario === 'continuous-gap') && videoSequence === 3) videoSequence += 20;
        const videoBytes = scenario === 'continuous-gap' && videoSequence > 3
          ? Buffer.from([0, 0, 0, 1, 0x41, 0x9a, 0x01]) : (scenario === 'continuous-parameters' && videoSequence >= 3 || scenario === 'start-parameters-only')
            ? Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0, 0x1e, 0x80]) : generated.stdout;
        const media = Buffer.alloc(22 + videoBytes.length); media.writeUInt32LE(videoBytes.length, 0);
        media[4] = 1; media[5] = codec === 'h264' ? 0 : 1; media.writeUInt16LE(videoSequence, 6);
        media[8] = 10; media.writeUInt16LE(320, 10); media.writeUInt16LE(180, 12); media.writeBigUInt64LE(BigInt(videoSequence) * 2000n, 14);
        videoBytes.copy(media, 22);
        const frame = application(1300, 0, media); frame[12] = codec === 'h265' ? 101 : 3; frame[14] = 1;
        const parts = codec === 'h265' || scenario.startsWith('start-') ? keyframePackets(frame, videoSequence++) : nvrPackets(frame, videoSequence++, 1, 1);
        for (const packet of parts) channel.send(packet);
      }, 100);
      }
      if (body.cmd === 1004 && sendVideo) clearInterval(sendVideo);
    };
  });
  server.on('connection', connection => {
    socket = connection;
    const send = (value: Record<string, unknown>): void => { connection.send(JSON.stringify({ data: JSON.stringify(value) })); };
    const info = (value: Record<string, unknown>): void => send({ action: 3, sessionId: 'synthetic-sign', sn: 'synthetic-station', channelId: 0, dataType: 'info', data: JSON.stringify(value) });
    connection.on('message', async raw => {
      const message = JSON.parse(JSON.parse(raw.toString()).data);
      if (message.action === 1) { if (scenario === 'cancel-start') controller.abort(); else send({ action: 1, code: 200 }); }
      else if (message.dataType === 'call') {
        send({ action: 3, sessionId: 'synthetic-sign', sn: 'synthetic-station', channelId: 0,
          dataType: 'call', data: JSON.stringify({ status: 200 }) });
        info({ format: 'SDP', value: scenario === 'fingerprint' ? peer.localDescription!.sdp.replace(/a=fingerprint:sha-256 [^\r\n]+/, 'a=fingerprint:sha-256 ' + Array(32).fill('AA').join(':')) : peer.localDescription!.sdp });
      } else if (message.dataType === 'info') {
        const data = JSON.parse(message.data);
        if (data.sdp) await peer.setRemoteDescription(new RTCSessionDescription(data.sdp, 'answer'));
        else if (data.candidate) await peer.addIceCandidate({ candidate: data.candidate, sdpMid: '0', sdpMLineIndex: 0 });
      }
    });
  });
  const controller = new AbortController();
  let current = true;
  let attached = 0;
  const state = new GatewayState(); state.registerCamera({ serial: 'synthetic-camera', name: 'Synthetic', model: 'T8E00', stationSerial: 'synthetic-station', streamSupported: false, doorbellSupported: false });
  let snapshots = 0, extractors = 0, diagnosticMedia = 0;
  const manager = new LiveStreamManager(state, { write: async () => { snapshots++; } } as never, { startStream: async () => session.start(), stopStream: async () => session.close() }, 5, undefined, undefined, (() => { extractors++; throw new Error("Unexpected snapshot extractor"); }) as never);
  manager.on("diagnostic-media", () => diagnosticMedia++);
  manager.on('warning', () => {});
  if (scenario === 'power-unordered' || scenario === 'power-undefined') {
    const create = RTCPeerConnection.prototype.createDataChannel;
    context.mock.method(RTCPeerConnection.prototype, 'createDataChannel', function (this: RTCPeerConnection, label: string, options: Parameters<RTCPeerConnection["createDataChannel"]>[1]) {
      const channel = create.call(this, label, { ...options, ordered: false });
      if (scenario === 'power-undefined') Object.defineProperty(channel, 'ordered', { value: undefined });
      return channel;
    });
  }
  const timingReports: NvrTimings[] = [];
  const latePictures: Buffer[] = [];
  const nativeVideoNow = performance.now.bind(performance);
  let videoProgressOffset = 0;
  let clientDataChannel: ReturnType<RTCPeerConnection["createDataChannel"]> | undefined;
  const session = new NvrRtcSession({ onEffectiveMode: value => modes.push(value), onTimings: value => timingReports.push(value), station: 'synthetic-station', camera: 'synthetic-camera', channel: 3,
    ...(scenario.startsWith('observer') ? { modeObserver: true, maximumLifetimeMilliseconds: null } : {}),
    powerTrial: scenario.startsWith('power'), liveControls: scenario.startsWith('live-') || scenario === 'continuous-controls', panReceiptOnly: ['live-pan-receiptonly', 'live-pan-nonzero'].includes(scenario),
    ...(scenario.startsWith('continuous-') || scenario.startsWith('start-') ? { maximumLifetimeMilliseconds: null, videoProgressNow: () => nativeVideoNow() + videoProgressOffset } : {}),
    guardTrial: scenario === 'guard', ...(scenario === 'guard' ? { userName: 'Synthetic' } : {}),
    cameraType: scenario.startsWith('history-') ? 105 : cameraType, historyOnly: scenario.startsWith('history-'), ...(s1Grace ? { s1FirstPictureGrace: true } : {}), sensor: scenario === 'legacy-first-lens' || s1Grace && cameraType === 89 && scenario !== 'start-s1-other-view' ? 0 : 1,
    administrator: scenario === 'live-encode-failure' ? 'invalid owner!' : 'synthetic-administrator', context: { host: 'security-smart-ie.eufylife.com', region: 'IE',
      authToken: 'synthetic-token', gtoken: 'synthetic-gtoken', sign: 'synthetic-sign' },
    signal: controller.signal, current: () => current, ready: (output, hint) => { attached++; if (scenario === 'missing-video-gap') { output.resume(); return; } if (scenario.startsWith('start-') && scenario !== 'start-no-ack-recording') {
      if (scenario === 'start-s1-late-video') output.on('data', (data: Buffer) => latePictures.push(Buffer.from(data)));
      else output.resume();
      return;
    } if (!scenario.startsWith('live-') && !scenario.startsWith('continuous-')) manager.attachSource('synthetic-camera', output, hint); } }, {
    socket: (url, protocols, options) => {
      assert.equal(url, 'wss://security-smart-ie.eufylife.com/v1/rtc/ws/join?reqtype=nvr');
      assert.equal(options.followRedirects, false); assert.equal(options.maxPayload, 65536);
      return new WebSocket(`ws://127.0.0.1:${(address as { port: number }).port}`, protocols, options);
    }, peer: () => {
      const client = new RTCPeerConnection({ iceServers: [], iceUseIpv6: false });
      if (scenario === 'repaired-gap' || scenario === 'missing-gap' || scenario === 'missing-video-gap' || scenario === 'full-queue') {
        const create = client.createDataChannel.bind(client);
        client.createDataChannel = (label, options) => {
          const channel = create(label, options);
          if (label === 'WebrtcDataChannel') clientDataChannel = channel;
          return channel;
        };
      }
      return client;
    },
  });
  try {
    if (scenario === 'repaired-gap' || scenario === 'missing-gap' || scenario === 'missing-video-gap' || scenario === 'full-queue') {
      await session.start();
      if (sendVideo) clearInterval(sendVideo);
      await new Promise(resolve => setTimeout(resolve, 250));
      assert.ok(clientDataChannel);
      const errors: NvrTrialError[] = [];
      session.output.on('error', error => { errors.push(error as NvrTrialError); });
      const nativeNow = performance.now.bind(performance);
      let offset = 0;
      const clock = context.mock.method(performance, 'now', () => nativeNow() + offset);
      const inject = (sequence: number, mode: number, channel = 2): void => {
        if (scenario === 'missing-video-gap') {
          const body = Buffer.alloc(22 + generated.stdout.length);
          body.writeUInt32LE(generated.stdout.length, 0);
          body.writeUInt16LE(sequence, 6);
          body[8] = 10; body.writeUInt16LE(320, 10); body.writeUInt16LE(180, 12);
          generated.stdout.copy(body, 22);
          const frame = application(1300, 0, body);
          frame[12] = 3; frame[14] = 1;
          for (const packet of keyframePackets(frame, sequence)) clientDataChannel!.onmessage?.({ data: packet });
        } else {
          const frame = application(1151, 0, Buffer.alloc(8));
          frame[14] = 0; frame.writeInt32LE(mode, 16);
          for (const packet of receivePackets(frame, sequence, channel)) clientDataChannel!.onmessage?.({ data: packet });
        }
      };
      try {
        if (scenario === 'full-queue') {
          for (const channel of [2, 3]) {
            inject(0, 1, channel);
            for (let sequence = 2; sequence < 10; sequence++) inject(sequence, 1, channel);
          }
          inject(10, 1);
          assert.equal(session.output.destroyed, false);
          assert.equal(session.stats.applicationSequenceRecoveries, 1);
          await new Promise(resolve => setImmediate(resolve));
          assert.deepEqual(errors, []);
          await session.close();
          return;
        }
        inject(0, 1);
        inject(2, 3);
        offset += 1001;
        inject(scenario === 'repaired-gap' ? 1 : 3, 0);
        if (scenario === 'repaired-gap') {
          assert.deepEqual(modes, [{ mode: 1 }, { mode: 0 }, { mode: 3 }]);
          assert.equal(session.output.destroyed, false);
          assert.equal(session.stats.applicationSequenceRecoveries, 0);
        } else {
          if (scenario === 'missing-gap') assert.deepEqual(modes, [{ mode: 1 }, { mode: 3 }, { mode: 0 }]);
          assert.equal(session.output.destroyed, false);
          assert.equal(session.stats.applicationSequenceRecoveries, 1);
        }
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(errors, []);
        if (scenario !== 'repaired-gap') {
          assert.equal(session.stats.reorderTimeoutChannel, scenario === 'missing-video-gap' ? 5 : 2);
          assert.equal(session.stats.reorderTimeoutExpected, 1);
          assert.equal(session.stats.reorderTimeoutWaiting, 2);
          assert.ok(session.stats.reorderTimeoutAgeMs >= 1000);
          assert.equal(session.stats.reorderTimeoutQueued, 2);
        } else {
          assert.equal(session.stats.reorderTimeoutChannel, -1);
        }
        const terminalStats = { ...session.stats };
        await session.close();
        assert.equal(session.stats.reorderTimeoutChannel, terminalStats.reorderTimeoutChannel);
        assert.equal(session.stats.reorderTimeoutQueued, terminalStats.reorderTimeoutQueued);
        if (scenario === 'repaired-gap') assert.equal(session.stats.stopUnconfirmed, 0);
      } finally { clock.mock.restore(); }
      return;
    }
    if (['identity', 'wrong-channel', 'wrong-type', 'fingerprint', 'unknown-channel', 'cancel-start', 'framing-flags'].includes(scenario) || scenario.startsWith('heartbeat-')) {
      const deadline = setTimeout(() => controller.abort(), 5000);
      try { await assert.rejects(session.start(), error => {
        assert.equal((error as { stage: string }).stage, ['identity', 'wrong-channel', 'wrong-type'].includes(scenario) ? 'identity_unmatched' : scenario === 'unknown-channel' ? 'channel' : scenario === 'cancel-start' ? 'cancelled' : scenario === 'framing-flags' || scenario.startsWith('heartbeat-') ? 'framing' : 'negotiation');
        if (scenario === 'framing-flags') {
          assert.equal((error as NvrTrialError).reason, 'ptcs_flags');
          assert.deepEqual(session.framingRejections, { flags: 32 });
        }
        if (scenario.startsWith('heartbeat-')) {
          assert.equal((error as NvrTrialError).reason, scenario === 'heartbeat-short' ? 'ptcs_packet_geometry' : 'ptcs_magic');
          assert.equal(session.stats.rejected, 32);
          assert.equal(session.stats.controlPackets, 0);
        }
        return true;
      }); } finally { clearTimeout(deadline); }
      assert.equal(commands.includes(1003), false); return;
    }
    if (scenario.startsWith('observer')) {
      await assert.rejects(session.start(), { stage: "admission" });
      await session.observeEffectiveMode();
      assert.deepEqual(commands, [9100]);
      assert.equal(attached, 0); assert.equal(session.stats.video, 0);
      assert.deepEqual(scheduled, []);
      await assert.rejects(session.readState(), { stage: "admission" });
      if (scenario === 'observer-signalling-close') {
        socket!.close(); await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(session.stats.signallingClosuresAfterModeObservation, 1);
        assert.equal(session.stats.signallingClosuresAfterVideo, 0);
      }
      sendMode(-106, 0, 1, 132); sendMode(3);
      const until = performance.now() + 2000;
      while (modes.length < 1 && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
      assert.deepEqual(modes, [{ mode: 3 }]);
      assert.equal(session.output.destroyed, false);
      await session.close();
      assert.deepEqual(modes, [{ mode: 3 }, null]);
      assert.deepEqual(commands, [9100]);
      assert.equal(session.stats.video, 0); assert.equal(diagnosticMedia, 0);
      return;
    }
    if(scenario.startsWith('power')) {
      if(scenario === 'power-unordered' || scenario === 'power-undefined') {
        await assert.rejects(session.preparePowerTrial(), /identity/);
        assert.equal(commands.includes(6250), false); await session.close(); return;
      }
      await session.preparePowerTrial();
      let dispatched=0;
      let phase=new AbortController();
      cancelPower=()=>phase.abort();
      if(scenario === 'power-cancel') {
        await assert.rejects(session.writePowerTrial('off',phase.signal,()=>{dispatched++;}),/cancelled/);
        phase=new AbortController();
      } else await session.writePowerTrial(scenario === 'power-noop' ? 'on' : 'off',phase.signal,()=>{dispatched++;});
      assert.equal(await session.readPowerTrial(phase.signal),scenario === 'power-noop' ? 'on' : 'off');
      await session.writePowerTrial('on',phase.signal,()=>{dispatched++;});
      assert.equal(await session.readPowerTrial(phase.signal),'on');
      assert.equal(dispatched,2);assert.deepEqual(commands,[9100,6250,1103,6250,1103]);
      assert.equal(attached,0);assert.equal(snapshots,0);assert.equal(diagnosticMedia,0);
      assert.ok(session.stats.staleReplies >= 14);
      await session.close();return;
    }
    if (scenario === 'guard') {
      await session.prepareGuardTrial();
      const phase = new AbortController(); let dispatched = 0;
      await session.validateGuardTrial(phase.signal);
      await session.writeGuardTrial(1, phase.signal, () => { dispatched++; });
      for (let index = 0; index < 3; index++) await assert.rejects(session.confirmGuardEffectiveTrial(1, phase.signal));
      await session.confirmGuardEffectiveTrial(1, phase.signal);
      for (let index = 0; index < 27; index++) await session.confirmGuardEffectiveTrial(1, phase.signal);
      await assert.rejects(session.confirmGuardEffectiveTrial(1, phase.signal));
      await session.validateGuardTrial(phase.signal, true);
      await session.writeGuardTrial(2, phase.signal, () => { dispatched++; });
      await session.confirmGuardEffectiveTrial(0, phase.signal);
      for (let index = 0; index < 186; index++) await session.confirmGuardEffectiveTrial(0, phase.signal);
      await assert.rejects(session.confirmGuardEffectiveTrial(0, phase.signal));
      assert.equal(dispatched, 2); assert.equal(commands.filter(command => command === 1224).length, 2);
      assert.equal(commands.filter(command => command === 1103).length, 218);
      assert.equal(attached, 0); assert.equal(snapshots, 0); assert.equal(diagnosticMedia, 0);
      assert.ok(session.stats.staleReplies >= 2);
      await session.close(); return;
    }
    if (scenario.startsWith('history-')) {
      await assert.rejects(session.start(), { stage: 'admission' });
      if (scenario === 'history-read') {
        assert.deepEqual(await session.readSavedEventHistory(), { events: [{
          local_start_time: '2026-12-06T15:00:00', utc_start_time: '2026-12-06T05:00:00.000Z', trigger_type: 2,
        }], truncated: false });
      } else {
        await assert.rejects(session.readSavedEventHistory(), { stage: scenario === 'history-refused' ? 'history' : 'cancelled' });
      }
      await session.close();
      assert.deepEqual(commands, [1306]);
      assert.equal(attached, 0);
      return;
    }
    if (scenario.startsWith('state-')) {
      if (['state-cancel', 'state-uncorrelated-cancel', 'state-uncorrelated-timeout', 'state-matching-error'].includes(scenario)) {
        await assert.rejects(session.readState(), error => {
          assert.equal((error as { stage: string }).stage, scenario.includes('cancel') ? 'cancelled' : 'state'); return true;
        });
        assert.equal(session.stats.staleReplies, scenario === 'state-matching-error' ? 0 : scenario === 'state-cancel' ? 0 : 1);
      }
      else {
        const result = await session.readState();
        assert.equal(result.configuredGuardMode, 2); assert.equal(result.effectiveGuardMode, 1); assert.equal(result.cameraPower, 'on');
        assert.equal(session.stats.staleReplies, scenario === 'state-bad-ack-padding' || scenario === 'state-uncorrelated-push' ? 3 : scenario === 'state-uncorrelated-error' ? 4 : 2);
      }
      assert.equal(session.stats.segmentNotEchoed, 0);
      assert.ok(session.output.writableEnded || session.output.destroyed);
      assert.deepEqual(commands, [9100, 1103]); assert.equal(attached, 0); assert.equal(snapshots, 0); assert.equal(diagnosticMedia, 0);
      await session.close(); return;
    }
    if (scenario === 'start-s1-empty' || scenario === 'start-s1-receipt-diagnostic' || scenario === 'start-s1-ack-empty' || scenario === 'start-s1-after-deadline') {
      const errors: NvrTrialError[] = [];
      session.output.on('error', error => errors.push(error as NvrTrialError));
      const opening = session.start();
      const rejected = scenario === 'start-s1-empty' || scenario === 'start-s1-receipt-diagnostic' || scenario === 'start-s1-after-deadline'
        ? assert.rejects(opening, { stage: 'start', reason: 'start_receipt_timeout' }) : null;
      if (!rejected) await opening;
      const limit = Date.now() + 8000;
      while (!scheduled.some(timer => timer.delay >= 14_000 && timer.delay <= 20_000) && Date.now() < limit) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      const timer = scheduled.find(timer => timer.delay >= 14_000 && timer.delay <= 20_000);
      assert.ok(timer, 'one finite first-picture deadline must remain owned');
      const nativeNow = performance.now.bind(performance);
      const clock = context.mock.method(performance, 'now', () => nativeNow() + (scenario === 'start-s1-after-deadline' ? 20_001 : timer.delay + 1));
      try {
        if (scenario !== 'start-s1-after-deadline') timer.fire();
        if (rejected) await rejected;
        else { await new Promise(resolve => setImmediate(resolve)); assert.equal(errors[0]?.stage, 'video'); }
      } finally { clock.mock.restore(); }
      assert.equal(session.stats.video, 0);
      if (scenario === 'start-s1-receipt-diagnostic') {
        assert.equal(session.stats.startReceiptWrongChannel, 1);
        assert.equal(session.stats.startReceiptWrongSegment, 1);
        assert.equal(session.stats.startReceiptOtherCommand, 1);
        assert.equal(session.stats.startReceiptWrongInnerCommand, 1);
        assert.equal(session.stats.startReceiptAcknowledged, 0);
        assert.equal(session.stats.startReceiptRejected, 0);
        assert.equal(session.stats.startReceiptMalformedJson, 0);
      }
      if (scenario === 'start-s1-ack-empty') assert.equal(session.stats.startReceiptAcknowledged, 1);
      await session.close();
      assert.equal(commands.filter(command => command === 1003).length, 1);
      return;
    }
    if (scenario.startsWith('start-')) {
      if (scenario === 'start-no-ack-recording') {
        const clip = await manager.recordClip('synthetic-camera', 6, 15000, true);
        const decoded = spawnSync('ffmpeg', ['-v', 'error', '-xerror', '-i', 'pipe:0', '-f', 'null', '-'], { input: clip });
        assert.equal(decoded.status, 0, decoded.stderr.toString());
        assert.ok(clip.length > 1000);
        assert.equal(extractors, 0);
      } else if (scenario === 'start-empty' || scenario === 'start-parameters-only' || scenario === 'start-s1-wrong-type' || scenario === 'start-s1-other-view') {
        await assert.rejects(session.start(), { stage: 'start', reason: 'start_receipt_timeout' });
        assert.equal(session.stats.video > 0, scenario === 'start-parameters-only');
      } else if (scenario === 'start-negative-ack' || scenario === 'start-cancel-no-ack' || scenario === 'start-stale-no-ack'
        || scenario === 'start-s1-negative-ack' || scenario === 'start-s1-cancel-no-ack' || scenario === 'start-s1-stale-no-ack') {
        await assert.rejects(session.start(), { stage: scenario === 'start-negative-ack' || scenario === 'start-s1-negative-ack' ? 'start' : 'cancelled' });
        assert.equal(session.stats.video > 0, scenario !== 'start-s1-cancel-no-ack' && scenario !== 'start-s1-stale-no-ack');
        if (scenario === 'start-negative-ack' || scenario === 'start-s1-negative-ack') assert.equal(session.stats.startReceiptRejected, 1);
      } else {
        await session.start();
        const before = session.stats.video;
        assert.ok(before > 0);
        const nextFrameDeadline = performance.now() + 2_000;
        while (session.stats.video <= before && !session.output.destroyed && performance.now() < nextFrameDeadline) {
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.ok(session.stats.video > before, 'video continued after the start result');
        assert.equal(session.output.destroyed, false);
        assert.equal(session.codec, codec);
        if (scenario === 'start-late-video') assert.ok(session.timings.firstVideo! - session.timings.mediaRequest! >= 4000);
        if (scenario === 'start-s1-late-video') {
          assert.ok(session.timings.firstVideo! - session.timings.mediaRequest! >= 6000);
          assert.equal(commands.filter(command => command === 1003).length, 1);
          const decoded = spawnSync('ffmpeg', ['-v', 'error', '-xerror', '-f', 'h264', '-i', 'pipe:0', '-f', 'null', '-'], { input: Buffer.concat(latePictures) });
          assert.equal(decoded.status, 0, decoded.stderr.toString());
        }
      }
      await session.close();
      assert.equal(commands.filter(command => command === 1003).length, 1);
      assert.equal(commands.filter(command => command === 1004).length, 1);
      assert.equal(session.stats.stopUnconfirmed, 0);
      return;
    }
    if (scenario.startsWith('continuous-')) {
      const errors: NvrTrialError[] = [];
      session.output.on('error', error => { errors.push(error as NvrTrialError); });
      session.output.resume();
      await session.start();

      // Keep the packet scenario's initial window, then allow busy local peers
      // bounded extra time to deliver the required frames before the lease check.
      await new Promise(resolve => setTimeout(resolve, 550));
      const progressDeadline = performance.now() + 2_000;
      while (session.stats.video < 3 && performance.now() < progressDeadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(session.stats.video >= 3);
      assert.ok(scheduled.length >= 2);
      assert.ok(scheduled.every(timer => timer.delay === 45_000));
      if (scenario === 'continuous-heartbeat') {
        clearInterval(sendVideo);

        // Drain already-sent video before checking that heartbeats do not renew
        // the lease. A late real-peer frame must legitimately replace its timer.
        const until = performance.now() + 2_000;
        while (session.stats.video < videoSequence && performance.now() < until) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(session.stats.video, videoSequence);
      }
      const activeTimer = scheduled.at(-1)!;
      scheduled[0]!.fire();
      assert.equal(session.output.destroyed, false);
      if (scenario === 'continuous-modes') {
        assert.deepEqual(modes, []);
        sendMode(-106, 0, 1, 132);
        sendMode(1, 2, 1);
        sendMode(1);
        sendMode(47);
        sendMode(3);
        const until = performance.now() + 2000;
        while (modes.length < 3 && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
        assert.deepEqual(modes, [{ mode: 1 }, { mode: null }, { mode: 3 }]);
        assert.equal(session.output.destroyed, false);
        assert.equal(commands.includes(1151), false);
        assert.equal(commands.includes(1224), false);
        await session.close();
        await session.close();
        assert.deepEqual(modes, [{ mode: 1 }, { mode: null }, { mode: 3 }, null]);
      } else if (scenario === 'continuous-controls') {
        await session.initialLiveSettings();
        await session.prepareLiveControl(false);
        await session.writeLiveControl({ kind: 'night', value: 1 }, controller.signal, () => {});
        assert.equal(commands.filter(command => command === 1277).length, 1);
        clearInterval(sendVideo);
        await new Promise(resolve => setTimeout(resolve, 100));
        videoProgressOffset = 11_000;
        let dispatched = 0;
        await assert.rejects(session.writeLiveControl({ kind: 'night', value: 1 }, controller.signal, () => { dispatched++; }), { stage: 'source_lifetime' });
        assert.equal(dispatched, 0);
        assert.equal(commands.filter(command => command === 1277).length, 1);

        // Heartbeats cannot restore the guaranteed budget needed by a control.
        const oldVideo = session.stats.video;
        videoProgressOffset = 12_000;
        sendHeartbeat();
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.ok(session.remainingLifetimeMilliseconds < 35_000);
        const videoTimer = scheduled.length;
        await session.close();
        assert.equal(session.stats.video, oldVideo);
        assert.equal(scheduled.length, videoTimer);
        assert.equal(dispatched, 0);
      } else if (scenario === 'continuous-video' || scenario === 'continuous-h265' || scenario === 'continuous-signalling-close') {
        if (scenario === 'continuous-signalling-close') {
          const before = session.stats.video;
          socket!.close();
          await new Promise(resolve => setTimeout(resolve, 250));
          assert.ok(session.stats.video > before);
          assert.equal(session.stats.signallingClosuresAfterVideo, 1);
          assert.equal(session.output.destroyed, false);
        }

        // Advance only the lease. Pending real-peer fragments retain real transport time.
        const freshVideo = once(session.output, 'data', { signal: AbortSignal.timeout(5_000) });
        videoProgressOffset = 180_000;
        await freshVideo;
        assert.ok(session.remainingLifetimeMilliseconds > 35_000);
        assert.equal(session.output.destroyed, false);
        assert.equal(commands.includes(1004), false);
        activeTimer.fire();
        assert.equal(session.output.destroyed, false);
        await session.close();
        scheduled.at(-1)!.fire();
        assert.equal(errors.length, 0);
      } else if (scenario === 'continuous-cancel') {
        controller.abort(); await session.close();
        activeTimer.fire();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.deepEqual(errors.map(error => error.stage), ['cancelled']);
      } else {
        if (scenario === 'continuous-gap' || scenario === 'continuous-parameters') {
          assert.equal(session.stats.videoSequenceRecoveries >= 1, scenario === 'continuous-gap');
          assert.ok(scheduled.length < session.stats.video);
        } else {
          clearInterval(sendVideo);
          if (scenario === 'continuous-heartbeat') {
            const before = session.stats.controlPackets;
            sendHeartbeat(); sendHeartbeat();
            await new Promise(resolve => setTimeout(resolve, 100));
            assert.ok(session.stats.controlPackets >= before + 2);
            assert.equal(scheduled.at(-1), activeTimer);
          }
        }
        activeTimer.fire();
        await session.close();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.deepEqual(errors.map(error => [error.stage, error.reason]), [['video', 'video_progress_timeout']]);
      }
      assert.equal(commands.filter(command => command === 1003).length, 1);
      assert.equal(commands.filter(command => command === 1004).length, 1);
      assert.equal(session.stats.stopUnconfirmed, 0);
      return;
    }
    if (scenario.startsWith('live-')) {
      session.output.on('data', () => {});
      await session.start();
      const values = await session.initialLiveSettings();
      assert.equal(values.night, ['live-malformed-read', 'live-oversized-read'].includes(scenario) ? null : 1);
      await new Promise(resolve => setTimeout(resolve, 400)); const before = session.stats.video;
      if (scenario === 'live-zero-identity') {
        await assert.rejects(session.prepareLiveControl(true)); assert.equal(commands.filter(command => command === 6030).length, 0);
        await session.close(); return;
      }
      if (scenario === 'live-read-close') {
        const read = session.readLiveSettings(); const rejected = assert.rejects(read);
        await new Promise(resolve => setTimeout(resolve, 50)); await session.close(); await rejected;
        assert.ok(commands.includes(1004)); return;
      }
      if (scenario === 'live-encode-failure') {
        let marked = false;
        await assert.rejects(session.writeLiveControl({ kind: 'pan', direction: 'left' }, controller.signal, () => { marked = true; }), { code: 'unavailable' });
        assert.equal(marked, false); await session.close(); return;
      }
      if (scenario === 'live-lifetime') {
        const realNow = performance.now(), initial = session.remainingLifetimeMilliseconds;
        let remaining = 34000;
        context.mock.method(performance, 'now', () => realNow + initial - remaining);
        await assert.rejects(session.writeLiveControl({ kind: 'night', value: 1 }, controller.signal, () => {}), { stage: 'source_lifetime' });
        remaining = 36000; await session.writeLiveControl({ kind: 'night', value: 1 }, controller.signal, () => {});
        remaining = 24000;
        await assert.rejects(session.writeLiveControl({ kind: 'quality', value: 1, sensor: 1 }, controller.signal, () => {}), { stage: 'source_lifetime' });
        remaining = 26000; await session.writeLiveControl({ kind: 'quality', value: 1, sensor: 1 }, controller.signal, () => {});
        remaining = 9000;
        await assert.rejects(session.writeLiveControl({ kind: 'zoom', level: 1 }, controller.signal, () => {}), { stage: 'source_lifetime' });
        remaining = 11000; await session.writeLiveControl({ kind: 'zoom', level: 1 }, controller.signal, () => {});
        await session.close(); return;
      }
      if (scenario === 'live-abort') {
        const action = new AbortController();
        const operation = session.writeLiveControl({ kind: 'pan', direction: 'left' }, action.signal, () => {});
        setTimeout(() => action.abort(), 20);
        await assert.rejects(operation, { code: 'outcome_unknown' });
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.equal(commands.filter(command => command === 6030).length, 1); assert.equal(session.controlStats.panData, 0);
        assert.equal(session.output.destroyed, false); await session.close(); return;
      }
      if (scenario === 'live-budget') {
        for (let index = 0; index < 249; index++) await session.readLiveSettings();
        await assert.rejects(session.prepareLiveControl(true), error => (error as { stage: string }).stage === 'segment_budget');
        await assert.rejects(session.readLiveSettings());
        await session.close(); assert.ok(commands.includes(1004)); assert.ok(!commands.includes(6030)); return;
      }
      await session.prepareLiveControl(true);
      if (['live-pan-ackonly', 'live-pan-nonzero', 'live-badcontrol'].includes(scenario)) {
        await assert.rejects(session.writeLiveControl({ kind: 'pan', direction: 'left' }, controller.signal, () => {}), { code: 'outcome_unknown' });
        await new Promise(resolve => setTimeout(resolve, 250));
        assert.ok(session.stats.video > before); assert.equal(session.output.destroyed, false);
        assert.equal(commands.filter(command => command === 6030).length, 1);
        if (scenario === 'live-pan-ackonly') assert.equal(session.controlStats.panAcknowledgedWithoutData, 1);
        if (scenario === 'live-pan-nonzero') { assert.equal(session.controlStats.panReceipts, 0); assert.equal(session.controlStats.rejected, 1); }
        await session.close(); return;
      }
      if (scenario === 'live-tracking') {
        await session.writeLiveControl({ kind: 'tracking', value: 1 }, controller.signal, () => {});
        assert.ok(session.stats.staleReplies >= 1); assert.equal(session.controlStats.panReceipts, 0);
        assert.equal(commands.filter(command => command === 6016).length, 1); assert.equal(session.output.destroyed, false);
        await session.close(); return;
      }
      if (scenario === 'live-pan-receiptonly') {
        const stale = session.stats.staleReplies;
        await session.writeLiveControl({ kind: 'pan', direction: 'left' }, controller.signal, () => {});
        await new Promise(resolve => setTimeout(resolve, 250));
        assert.ok(session.stats.staleReplies > stale);
        assert.equal(session.controlStats.panReceipts, 1); assert.equal(session.controlStats.panData, 0);
        assert.equal(session.controlStats.panTimeouts, 0); assert.equal(session.output.destroyed, false);
        await session.close(); return;
      }
      await session.writeLiveControl({ kind: 'pan', direction: 'left' }, controller.signal, () => {});
      await session.writeLiveControl({ kind: 'zoom', level: 2 }, controller.signal, () => {});
      await new Promise(resolve => setTimeout(resolve, 250));
      assert.ok(session.stats.video > before); assert.equal(session.output.destroyed, false);
      assert.equal(session.controlStats.panData, 1);
      await session.close(); assert.ok(commands.includes(1004));
      assert.equal(commands.filter(command => command === 6030).length, 1);
      return;
    }
    const clip = await manager.recordClip('synthetic-camera', 10, 75000, true);
    const decoded = spawnSync('ffmpeg', ['-v', 'error', '-xerror', '-i', 'pipe:0', '-f', 'null', '-'], { input: clip });
    assert.equal(decoded.status, 0, decoded.stderr.toString()); assert.ok(clip.length > 1000); assert.equal(session.codec, codec); assert.equal(snapshots, 0); assert.equal(extractors, 0); assert.equal(diagnosticMedia, 0); assert.equal(attached, 1); assert.deepEqual(commands, scenario === 'inventory-repeat' ? [9100, 9100, 1003, 1004] : [9100, 1003, 1004]);
    controller.abort(); await session.close(); await session.close();
    assert.deepEqual(commands, scenario === 'inventory-repeat' ? [9100, 9100, 1003, 1004] : [9100, 1003, 1004]); assert.equal(session.stats.stopUnconfirmed, 0);
    assert.equal(session.stats.inventoryRepeated, scenario === 'inventory-repeat' ? 1 : 0);
    assert.equal(timingReports.length, 1);
    const timing = timingReports[0]!;
    assert.equal(Object.isFrozen(timing), true);
    assert.ok(Object.values(timing).every(value => Number.isInteger(value) && value! >= 0));
    assert.ok(timing.offer! <= timing.answerSent!);
    assert.ok(timing.channelOpen! <= timing.mediaRequest!);
    assert.ok(timing.mediaRequest! <= timing.firstVideo!);
    if (scenario === 'zero-segment-lifecycle') assert.equal(session.stats.segmentNotEchoed, 3);
    if (scenario === 'h265' || scenario === 'sequence-gap') {
      assert.ok(session.stats.channel5Frames > 0);
      if (scenario === 'h265') assert.ok(session.stats.controlPackets >= 40);
      assert.equal(session.stats.rejected, 0);
      assert.deepEqual(session.framingRejections, {});
    }
    if (scenario === 'sequence-gap') {
      assert.equal(session.stats.applicationSequenceRecoveries, 1);
      assert.equal(session.stats.videoSequenceRecoveries, 1);
    }
  } finally {
    if (sendVideo) clearInterval(sendVideo); await session.close(); await manager.close(); socket?.terminate(); await peer.close(); await new Promise<void>(resolve => server.close(() => resolve()));
    assert.ok(timingReports.length <= 1);
    if (scenario.startsWith('power') || scenario === 'guard') assert.equal(timingReports.length, 0);
  }
});


for (const reason of ['session_mismatch', 'station_mismatch', 'channel_mismatch', 'relay_shape', 'relay_fields', 'offer_order', 'peer_setup', 'remote_description'] as const) {
  test(`early NVR negotiation preserves ${reason} and retires the socket`, { timeout: 5000 }, async context => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, 'listening');
    const address = server.address() as { port: number };
    let socket: WebSocket | undefined, peer: RTCPeerConnection | undefined;
    const sdp = ['v=0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'a=mid:0',
      'a=ice-ufrag:synthetic', 'a=ice-pwd:syntheticPasswordAtLeast22', 'a=setup:actpass',
      'a=fingerprint:sha-256 ' + Array(32).fill('AA').join(':'), 'a=sctp-port:5000', 'a=max-message-size:262144', ''].join('\r\n');
    server.on('connection', connection => {
      socket = connection;
      const send = (value: Record<string, unknown>): void => { connection.send(JSON.stringify({ data: JSON.stringify(value) })); };
      const response = (dataType: string, data: Record<string, unknown>): void => send({ action: 3,
        sessionId: reason === 'session_mismatch' ? 'private-other-session' : 'synthetic-sign',
        sn: reason === 'station_mismatch' ? 'private-other-station' : 'synthetic-station',
        channelId: reason === 'channel_mismatch' ? 1 : 0, dataType, data: JSON.stringify(data) });
      connection.on('message', raw => {
        const message = JSON.parse(JSON.parse(raw.toString()).data);
        if (message.action === 1) send({ action: 1, code: 200 });
        else if (message.dataType === 'call') {
          if (reason === 'relay_shape') response('call', { status: 100, turn: 'private-relay' });
          else if (reason === 'relay_fields') response('call', { status: 100, turn: { host: 'private.local', username: 'private-user', credential: 'private-password' } });
          else {
            if (reason !== 'offer_order') response('call', { status: 200 });
            response('info', { format: 'SDP', value: sdp });
          }
        }
      });
    });
    const controller = new AbortController();
    const session = new NvrRtcSession({ station: 'synthetic-station', camera: 'synthetic-camera', channel: 3,
      administrator: 'synthetic-owner', context: { host: 'security-smart-eu.eufylife.com', region: 'EU',
        authToken: 'synthetic-token', gtoken: 'synthetic-gtoken', sign: 'synthetic-sign' },
      signal: controller.signal, current: () => true, ready: () => assert.fail('Must not start media') }, {
      socket: (_url, protocols, options) => new WebSocket(`ws://127.0.0.1:${address.port}`, protocols, options),
      peer: () => {
        if (reason === 'peer_setup') throw new Error('private-library-error');
        peer = new RTCPeerConnection({ iceServers: [], iceUseIpv6: false });
        context.mock.method(peer, 'setRemoteDescription', async () => { throw new Error('private-library-error'); });
        return peer;
      },
    });
    let outputError: unknown;
    session.output.once('error', error => { outputError = error; });
    try {
      await assert.rejects(session.start(), error => {
        assert.ok(error instanceof NvrTrialError); assert.equal(error.stage, 'negotiation'); assert.equal(error.reason, reason);
        assert.equal(error.message.includes('private'), false); assert.equal(error.cause, undefined); return true;
      });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.ok(outputError instanceof NvrTrialError); assert.equal(outputError.reason, reason);
      assert.equal(session.stats.packets, 0); assert.equal(session.stats.video, 0);
    } finally {
      await session.close(); socket?.terminate(); await peer?.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}


test('viewer-owned lifetime cannot be used for guard or camera-power trials', () => {
  for (const trial of [{ guardTrial: true }, { powerTrial: true }]) {
    assert.throws(() => new NvrRtcSession({ station: 'synthetic-station', camera: 'synthetic-camera', channel: 3,
      administrator: 'synthetic-administrator', context: { host: 'security-smart-ie.eufylife.com', region: 'IE',
        authToken: 'synthetic', gtoken: 'synthetic', sign: 'synthetic' }, maximumLifetimeMilliseconds: null,
      ...trial, signal: new AbortController().signal, current: () => true, ready: () => {} }), { stage: 'admission' });
  }
});


test('standalone state queries require the finite diagnostic lifetime', async () => {
  const session = new NvrRtcSession({ station: 'synthetic-station', camera: 'synthetic-camera', channel: 3,
    administrator: 'synthetic-administrator', context: { host: 'security-smart-ie.eufylife.com', region: 'IE',
      authToken: 'synthetic', gtoken: 'synthetic', sign: 'synthetic' }, maximumLifetimeMilliseconds: null,
    signal: new AbortController().signal, current: () => true, ready: () => {} }, {
    socket: () => { assert.fail('State must refuse viewer-owned lifetime before opening a socket'); },
    peer: () => { assert.fail('State must refuse viewer-owned lifetime before creating a peer'); },
  });
  await assert.rejects(session.readState(), { stage: 'admission' });
  assert.equal(session.remainingLifetimeMilliseconds, 0);
});


for (const scenario of ['timeout', 'unexpected-action', 'before-auth', 'busy'] as const) {
  test(`call failure distinguishes ${scenario} without creating a media peer`, { timeout: 5000 }, async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, 'listening');
    const address = server.address() as { port: number };
    let calls = 0, peers = 0;
    const sockets: WebSocket[] = [];
    server.on('connection', socket => {
      sockets.push(socket);
      const send = (value: Record<string, unknown>): void => {
        socket.send(JSON.stringify({ data: JSON.stringify(value) }));
      };
      socket.on('message', raw => {
        const message = JSON.parse(JSON.parse(raw.toString()).data);
        if (message.action === 1) {
          send(scenario === 'before-auth' ? { action: 3 } : { action: 1, code: 200 });
        } else if (message.dataType === 'call') {
          calls++;
          send({ action: scenario === 'unexpected-action' ? 7 : 3,
            sessionId: 'synthetic-sign', sn: 'synthetic-station', channelId: 0,
            dataType: 'call', data: JSON.stringify({ status: scenario === 'busy' ? 486 : 408,
              message: 'private-vendor-detail' }) });
        }
      });
    });
    const session = new NvrRtcSession({ station: 'synthetic-station', camera: 'synthetic-station', channel: 0,
      cameraType: 314, administrator: 'synthetic-owner',
      context: { host: 'security-smart-eu.eufylife.com', region: 'EU',
        authToken: 'synthetic-token', gtoken: 'synthetic-gtoken', sign: 'synthetic-sign' },
      signal: new AbortController().signal, current: () => true,
      ready: () => assert.fail('A refused call cannot deliver media') }, {
      socket: (_url, protocols, options) => new WebSocket(`ws://127.0.0.1:${address.port}`, protocols, options),
      peer: () => { peers++; throw new Error('No peer should be created'); },
    });
    session.output.on('error', () => {});
    try {
      await assert.rejects(session.start(), error => {
        assert.ok(error instanceof NvrTrialError);
        assert.equal(error.stage, scenario === 'busy' ? 'busy' : 'call');
        assert.equal(error.reason, scenario === 'timeout' ? 'call_timeout'
          : scenario === 'busy' ? 'unspecified' : 'call_unexpected_action');
        assert.equal(error.cause, undefined);
        assert.equal(JSON.stringify(error).includes('private-vendor-detail'), false);
        return true;
      });
      await session.close();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(calls, scenario === 'before-auth' ? 0 : 1);
      assert.equal(peers, 0);
      assert.equal(session.stats.packets, 0);
      assert.equal(session.stats.video, 0);
      assert.ok(sockets.every(socket => socket.readyState !== WebSocket.OPEN));
    } finally {
      await session.close();
      for (const socket of sockets) socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}
