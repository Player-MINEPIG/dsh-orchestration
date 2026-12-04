import test from 'node:test';
import assert from 'node:assert/strict';
import { tunnelConfiguration } from '../../scripts/cloudflare/config.mjs';

const fixture={tunnel:'12345678-1234-1234-1234-123456789abc',credentialsFile:'/etc/cloudflared/tunnel.json',teamName:'example-team',webHostname:'web.example.test',nodeHostname:'nodes.example.test',webPort:3080,nodePort:3086,webAudience:'a'.repeat(64),nodeAudience:'b'.repeat(64)};
test('named tunnel separates browser and service identities with local origins and a deny fallback',()=>{
  const config=tunnelConfiguration(fixture);
  const web=config.ingress.find(row=>row.service==='http://127.0.0.1:3080');
  const node=config.ingress.find(row=>row.service==='http://127.0.0.1:3086');
  assert.deepEqual(web.originRequest.access,{required:true,teamName:'example-team',audTag:['a'.repeat(64)]});
  assert.deepEqual(node.originRequest.access,{required:true,teamName:'example-team',audTag:['b'.repeat(64)]});
  assert.equal(node.path,'^/dsh-task/v1/commands$');
  assert.deepEqual(config.ingress.at(-1),{service:'http_status:404'});
  assert.equal(config.ingress[0].hostname,fixture.webHostname);assert.equal(config.ingress[0].service,'http_status:404');
});
test('invalid or combined identities, origins and credentials paths fail before a config is emitted',()=>{
  for(const change of [{webHostname:'*.example.test'},{nodeHostname:fixture.webHostname},{webHostname:'https://web.example.test'},{webHostname:'127.0.0.1'},{webPort:0},{nodePort:3080},{credentialsFile:'relative.json'},{tunnel:'quick-tunnel'},{nodeAudience:fixture.webAudience},{teamName:'https://team'},{webAudience:''}]) assert.throws(()=>tunnelConfiguration({...fixture,...change}));
});
test('a browser-only tunnel publishes no node origin or service application',()=>{
  const {nodeHostname,nodePort,nodeAudience,...web}=fixture;
  const config=tunnelConfiguration(web);
  assert.equal(config.ingress.length,3);
  assert.ok(config.ingress.every(row=>row.hostname!==fixture.nodeHostname));
});
