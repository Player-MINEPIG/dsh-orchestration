import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function hostname(value) {
  if (typeof value !== 'string' || value.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$/.test(value)) throw new Error('An exact lowercase DNS hostname is required');
  return value;
}
function audience(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('An Access application AUD is required');
  return value;
}
function port(value) {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error('An explicit local port is required');
  return value;
}
export function tunnelConfiguration(input) {
  if (!input || typeof input !== 'object') throw new Error('A tunnel configuration object is required');
  const web = hostname(input.webHostname), node = input.nodeHostname === undefined ? null : hostname(input.nodeHostname);
  if (web === node) throw new Error('Browser and node hostnames must differ');
  if (typeof input.tunnel !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(input.tunnel)) throw new Error('A named tunnel UUID is required');
  if (typeof input.credentialsFile !== 'string' || !isAbsolute(input.credentialsFile)) throw new Error('An absolute tunnel credentials file path is required');
  if (typeof input.teamName !== 'string' || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(input.teamName)) throw new Error('An Access team name is required');
  const webPort = port(input.webPort), nodePort = node ? port(input.nodePort) : null;
  if (webPort === nodePort) throw new Error('Browser and signed node listeners must use different local ports');
  const webAud = audience(input.webAudience), nodeAud = node ? audience(input.nodeAudience) : null;
  if (webAud === nodeAud) throw new Error('Browser and node applications must have different audiences');
  const access = aud => ({ required: true, teamName: input.teamName, audTag: [aud] });
  return {
    tunnel: input.tunnel,
    'credentials-file': input.credentialsFile,
    ingress: [
      { hostname: web, path: '^/dsh-task/.*', service: 'http_status:404' },
      { hostname: web, service: `http://127.0.0.1:${webPort}`, originRequest: { httpHostHeader: web, access: access(webAud) } },
      ...(node ? [{ hostname: node, path: '^/dsh-task/v1/commands$', service: `http://127.0.0.1:${nodePort}`, originRequest: { httpHostHeader: node, access: access(nodeAud) } }] : []),
      { service: 'http_status:404' },
    ],
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const input = JSON.parse(await readFile(process.argv[2], 'utf8'));
    process.stdout.write(JSON.stringify(tunnelConfiguration(input), null, 2) + '\n');
  } catch {
    process.stderr.write('Invalid local tunnel configuration; see docs/cloudflare-tunnel.md.\n');
    process.exitCode = 1;
  }
}
