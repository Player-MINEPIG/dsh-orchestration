import {testPersonal} from './browser-personal.mjs';
import {testCentralSteward} from './browser-central-steward.mjs';
import {testTaskTimelines} from './browser-task-timelines.mjs';
import {testStewardTopicControls} from "./browser-steward-topic-controls.mjs";
import {testStewardProgress} from './browser-steward-progress.mjs';
import { testActiveSurfaces } from './browser-active-surfaces.mjs';
import {testStewardTopicRouter} from './browser-steward-topic-router.mjs';
import { testTaskCheckins } from "./browser-task-checkins.mjs";
import { testStewardScopeResponses } from "./browser-steward.mjs";
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { testStewardContinuity } from './browser-steward-continuity.mjs';
import { testStewardWorkbench } from './browser-steward-workbench.mjs';
import {testStewardProjectPermissions} from './browser-steward-project-permissions.mjs';
import { testNativeStewardMedia } from './browser-native-steward-media.mjs';
import { testNativeSteward } from './browser-native-steward.mjs';
import { testNativeProject } from './browser-native-project.mjs';
import { testSettings } from './browser-settings.mjs';
import { testExecutorAlerts } from './browser-executor-alerts.mjs';
import { testTaskCenterSelection } from '../../scripts/validation/task-center-selection-browser.mjs';

const output = resolve(process.env.DSH_BROWSER_OUTPUT || join(tmpdir(), 'dsh-ci-browser'));
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.DSH_BROWSER_CHANNEL ? { channel: process.env.DSH_BROWSER_CHANNEL } : {}) });
const results = [];
const groups = JSON.parse(process.env.DSH_BROWSER_GROUPS || '[]');
let selected = 0;
console.log(`Browser evidence: ${output}`);
try {
  for (const [name, run] of [['central steward across devices', testCentralSteward], ['task session timelines', testTaskTimelines], ['settings', testSettings], ['executor alerts', testExecutorAlerts], ['responsible task check-ins', testTaskCheckins], ['task center polling selection', testTaskCenterSelection], ['personal project overview',testPersonal], ['production native project conversation', testNativeProject], ['steward delayed scope responses', testStewardScopeResponses], ['native steward conversation', testNativeSteward], ['native steward models and media',testNativeStewardMedia], ['steward project creation and request permissions',testStewardProjectPermissions], ['steward independent workbench',testStewardWorkbench], ['steward continuity and pending presentation',testStewardContinuity], ['steward semantic topic router and overview',testStewardTopicRouter], ['steward topic placement, recipients and correction',testStewardTopicControls], ['steward readable progress and native files',testStewardProgress], ['remaining active frontend surfaces', testActiveSurfaces]]) {
    if (groups.length && !groups.some(group => name.includes(group))) continue;
    selected++;
    try {
      const result = await run(browser, { output });
      results.push({ name, status: 'passed', result });
      console.log(`PASS ${name}`);
    } catch (error) {
      results.push({ name, status: 'failed', error: error.stack ?? String(error) });
      throw error;
    } finally { writeFileSync(join(output, 'results.json'), JSON.stringify(results, null, 2) + '\n'); }
  }
  if (!selected) throw new Error('No browser groups matched DSH_BROWSER_GROUPS');
} finally { await browser.close(); }
