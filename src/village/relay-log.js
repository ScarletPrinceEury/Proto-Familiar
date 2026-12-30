/**
 * relay-log.js — every message I passed on, or tried to (logs/relays.jsonl).
 *
 * One line per message. A sent one says where it landed (discord-gateway.js);
 * since 0.14.181 one that didn't go out is there too, `sent: false` with why.
 * Before, only the sent ones were, so a message that bounced left no trace.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RELAYS_LOG = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'logs', 'relays.jsonl');

export async function appendRelayLine(line, file = RELAYS_LOG) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.appendFile(file, `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`, 'utf8');
}
