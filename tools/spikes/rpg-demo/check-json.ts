#!/usr/bin/env bun
/**
 * Validation helpers + --json stdout contract self-check for the RPG Visual Demo spike.
 *
 * `validateRpgDemoPageResult` / `validateRpgDemoReport` are pure functions exported for the
 * static contract tests (no Chrome launch). Running this file directly:
 *   bun run tools/spikes/rpg-demo/check-json.ts            spawn run.ts --json and verify the
 *                                                          stdout contract + report validity
 *   bun run tools/spikes/rpg-demo/check-json.ts --report <file>   validate a saved report
 *   bun run tools/spikes/rpg-demo/check-json.ts --self-test       positive fixture + negative mutations
 *
 * Zero npm dependencies: only Node/Bun built-ins.
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SPIKE_DIR = dirname(fileURLToPath(import.meta.url));
const RUN_TS_FILE = join(SPIKE_DIR, 'run.ts');

export interface ValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

const STAGE_NAMES = ['world', 'walk', 'dialogue-partial', 'dialogue-full', 'combat', 'reward'] as const;
const PASS_NAMES = ['rpg-scene', 'rpg-present'] as const;
const EVIDENCE_LEVEL = 'headless-browser-dual-backend' as const;
const REQUIRED_CHECK_IDS = [
  'env.navigator-gpu',
  'env.webgpu-device',
  'env.webgl2-device',
  'shader.injected-assets',
  'assets.procedural-atlases',
  'tiles.rpg-projection-match',
  'rpg.localization-preserves-semantics',
  'stage.world.tile-orientation',
  'stage.world.dual-backend',
  'stage.world.render-graph',
  'stage.walk.dual-backend',
  'stage.walk.render-graph',
  'rpg.exploration-path',
  'stage.dialogue-partial.dual-backend',
  'stage.dialogue-partial.render-graph',
  'typewriter.partial',
  'text.partial-glyph-orientation',
  'stage.dialogue-full.dual-backend',
  'stage.dialogue-full.render-graph',
  'typewriter.full',
  'text.full-glyph-orientation',
  'rpg.dialogue-quest',
  'stage.combat.dual-backend',
  'stage.combat.render-graph',
  'stage.reward.dual-backend',
  'stage.reward.render-graph',
  'rpg.combat-victory-rewards',
  'rpg.combat-stage-state',
  'stages.distinct-hashes',
  'stages.pairwise-pixel-diff',
  'render.present-pass-matches-offscreen',
  'screenshot.canvas-presentation',
  'screenshot.offscreen-png',
  'animation.hero-idle-walk',
  'typewriter.deterministic-and-layout',
  'cleanup.resources',
  'diagnostics.uncaptured-errors',
  'diagnostics.error-scope',
  'diagnostics.device-lost',
  'diagnostics.gl-errors',
  'diagnostics.page-errors',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isHexHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function requireRecordField(
  container: Record<string, unknown>,
  key: string,
  prefix: string,
  errors: string[],
): Record<string, unknown> | null {
  const value = container[key];
  if (!isRecord(value)) {
    errors.push(`${prefix}${prefix.length > 0 ? '.' : ''}${key} must be an object (got ${describe(value)})`);
    return null;
  }
  return value;
}

function expectEqual(
  actual: unknown,
  expected: unknown,
  path: string,
  errors: string[],
): void {
  if (actual !== expected) {
    errors.push(`${path} must be ${JSON.stringify(expected)} (got ${JSON.stringify(actual)})`);
  }
}

function expectTrue(value: unknown, path: string, errors: string[]): void {
  if (value !== true) errors.push(`${path} must be true (got ${JSON.stringify(value)})`);
}

function expectStringSet(
  actual: unknown,
  expected: readonly string[],
  path: string,
  errors: string[],
): void {
  if (!Array.isArray(actual)) {
    errors.push(`${path} must be an array`);
    return;
  }
  const set = new Set(actual);
  for (const item of expected) {
    if (!set.has(item)) errors.push(`${path} must include ${JSON.stringify(item)}`);
  }
}

function expectExactStringArray(
  actual: unknown,
  expected: readonly string[],
  path: string,
  errors: string[],
): void {
  if (!Array.isArray(actual) || actual.length !== expected.length) {
    errors.push(`${path} must be an array of length ${expected.length} (got ${JSON.stringify(actual)})`);
    return;
  }
  for (let index = 0; index < expected.length; index += 1) {
    if (actual[index] !== expected[index]) {
      errors.push(`${path}[${index}] must be ${JSON.stringify(expected[index])} (got ${JSON.stringify(actual[index])})`);
    }
  }
}

// ── Section validators (shared by page result + driver report) ──────────────

function validateChecks(
  value: unknown,
  requireAllPass: boolean,
  errors: string[],
  prefix = 'checks',
): void {
  if (!Array.isArray(value)) {
    errors.push(`${prefix} must be an array`);
    return;
  }
  if (value.length === 0) {
    errors.push(`${prefix} must not be empty`);
    return;
  }
  const seen = new Set<string>();
  value.forEach((raw, index) => {
    const path = `${prefix}[${index}]`;
    if (!isRecord(raw)) {
      errors.push(`${path} must be an object`);
      return;
    }
    if (!isNonEmptyString(raw['id'])) errors.push(`${path}.id must be a non-empty string`);
    else {
      if (seen.has(raw['id'])) errors.push(`${prefix} has duplicate id ${JSON.stringify(raw['id'])}`);
      seen.add(raw['id']);
    }
    if (!isNonEmptyString(raw['group'])) errors.push(`${path}.group must be a non-empty string`);
    if (typeof raw['pass'] !== 'boolean') errors.push(`${path}.pass must be boolean`);
    else if (requireAllPass && raw['pass'] !== true) {
      errors.push(`${path} (${String(raw['id'] ?? '?')}) must pass when ok is true`);
    }
    if (typeof raw['detail'] !== 'string') errors.push(`${path}.detail must be a string`);
    if (!('expected' in raw)) errors.push(`${path}.expected is missing`);
    if (!('actual' in raw)) errors.push(`${path}.actual is missing`);
  });
  if (requireAllPass) {
    for (const id of REQUIRED_CHECK_IDS) {
      if (!seen.has(id)) errors.push(`${prefix} missing required check id ${JSON.stringify(id)}`);
    }
  }
}

function validateGraph(report: unknown, path: string, errors: string[]): void {
  if (!isRecord(report)) {
    errors.push(`${path} must be an object`);
    return;
  }
  expectExactStringArray(report['executed'], PASS_NAMES, `${path}.executed`, errors);
  expectExactStringArray(report['skipped'], [], `${path}.skipped`, errors);
  expectExactStringArray(report['degradations'], [], `${path}.degradations`, errors);
}

function validateSceneStats(
  stats: unknown,
  expectedSprites: number,
  path: string,
  errors: string[],
): void {
  if (!isRecord(stats)) {
    errors.push(`${path} must be an object`);
    return;
  }
  expectEqual(stats['sprites'], expectedSprites, `${path}.sprites`, errors);
  expectEqual(stats['batches'], 4, `${path}.batches`, errors);
  expectEqual(stats['drawCalls'], 4, `${path}.drawCalls`, errors);
  expectEqual(stats['vertices'], expectedSprites * 4, `${path}.vertices`, errors);
  expectEqual(stats['indices'], expectedSprites * 6, `${path}.indices`, errors);
}

function validatePresentStats(stats: unknown, path: string, errors: string[]): void {
  if (!isRecord(stats)) {
    errors.push(`${path} must be an object`);
    return;
  }
  expectEqual(stats['sprites'], 1, `${path}.sprites`, errors);
  expectEqual(stats['batches'], 1, `${path}.batches`, errors);
  expectEqual(stats['drawCalls'], 1, `${path}.drawCalls`, errors);
  expectEqual(stats['vertices'], 4, `${path}.vertices`, errors);
  expectEqual(stats['indices'], 6, `${path}.indices`, errors);
}

function validateTileStats(stats: unknown, path: string, errors: string[]): void {
  if (!isRecord(stats)) {
    errors.push(`${path} must be an object`);
    return;
  }
  expectEqual(stats['totalTiles'], 51, `${path}.totalTiles`, errors);
  expectEqual(stats['emittedTiles'], 51, `${path}.emittedTiles`, errors);
  expectEqual(stats['culledTiles'], 0, `${path}.culledTiles`, errors);
  expectEqual(stats['emptyTiles'], 45, `${path}.emptyTiles`, errors);
  expectEqual(stats['layers'], 2, `${path}.layers`, errors);
}

function validateComparison(
  comparison: unknown,
  path: string,
  errors: string[],
  expectedHashes: { readonly actual: string; readonly expected: string },
): void {
  if (!isRecord(comparison)) {
    errors.push(`${path} must be an object`);
    return;
  }
  expectTrue(comparison['passed'], `${path}.passed`, errors);
  expectEqual(comparison['width'], 320, `${path}.width`, errors);
  expectEqual(comparison['height'], 180, `${path}.height`, errors);
  expectEqual(comparison['expectedWidth'], 320, `${path}.expectedWidth`, errors);
  expectEqual(comparison['expectedHeight'], 180, `${path}.expectedHeight`, errors);
  expectTrue(comparison['dimensionsMatch'], `${path}.dimensionsMatch`, errors);
  expectEqual(comparison['totalPixels'], 320 * 180, `${path}.totalPixels`, errors);
  const tolerance = comparison['tolerance'];
  if (tolerance !== 0 && tolerance !== 1) {
    errors.push(`${path}.tolerance must be 0 or 1 (got ${JSON.stringify(tolerance)})`);
  }
  const mismatchPixels = comparison['mismatchPixels'];
  const maxChannelDelta = comparison['maxChannelDelta'];
  if (!isNonNegativeInteger(mismatchPixels)) {
    errors.push(`${path}.mismatchPixels must be a non-negative integer`);
  } else if (mismatchPixels !== 0) {
    errors.push(`${path}.mismatchPixels must be 0 for a passing dual-backend stage (got ${mismatchPixels})`);
  }
  if (!isNonNegativeInteger(maxChannelDelta)) {
    errors.push(`${path}.maxChannelDelta must be a non-negative integer`);
  } else if (tolerance === 0 && maxChannelDelta !== 0) {
    errors.push(`${path}.maxChannelDelta must be 0 at tolerance 0 (got ${maxChannelDelta})`);
  } else if (tolerance === 1 && maxChannelDelta > 1) {
    errors.push(`${path}.maxChannelDelta must be <= 1 at tolerance 1 (got ${maxChannelDelta})`);
  }
  expectEqual(comparison['mismatchRatio'], 0, `${path}.mismatchRatio`, errors);
  expectTrue(comparison['hashesMatch'], `${path}.hashesMatch`, errors);
  if (!isHexHash(comparison['actualHash'])) errors.push(`${path}.actualHash must be a 16-hex hash`);
  if (!isHexHash(comparison['expectedHash'])) errors.push(`${path}.expectedHash must be a 16-hex hash`);
  if (comparison['actualHash'] !== expectedHashes.actual) {
    errors.push(`${path}.actualHash must equal the WebGPU stage hash`);
  }
  if (comparison['expectedHash'] !== expectedHashes.expected) {
    errors.push(`${path}.expectedHash must equal the WebGL2 stage hash`);
  }
  if (comparison['actualHash'] !== comparison['expectedHash']) {
    errors.push(`${path} actual/expected hashes must match`);
  }
}

function validatePresentComparison(
  comparison: unknown,
  path: string,
  errors: string[],
  webgl2Hash: string,
): void {
  if (!isRecord(comparison)) {
    errors.push(`${path} must be an object`);
    return;
  }
  expectTrue(comparison['passed'], `${path}.passed`, errors);
  expectEqual(comparison['mismatchPixels'], 0, `${path}.mismatchPixels`, errors);
  expectEqual(comparison['maxChannelDelta'], 0, `${path}.maxChannelDelta`, errors);
  expectEqual(comparison['tolerance'], 0, `${path}.tolerance`, errors);
  expectTrue(comparison['hashesMatch'], `${path}.hashesMatch`, errors);
  if (comparison['actualHash'] !== webgl2Hash || comparison['expectedHash'] !== webgl2Hash) {
    errors.push(`${path} hashes must equal the WebGL2 offscreen stage hash`);
  }
}

function validateTextOrientation(
  value: unknown,
  path: string,
  expectedGlyphs: number,
  errors: string[],
): void {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`);
    return;
  }
  for (const backend of ['webgpu', 'webgl2'] as const) {
    const mask = value[backend];
    const maskPath = `${path}.${backend}`;
    if (!isRecord(mask)) {
      errors.push(`${maskPath} must be an object`);
      continue;
    }
    expectTrue(mask['passed'], `${maskPath}.passed`, errors);
    expectEqual(mask['glyphsChecked'], expectedGlyphs, `${maskPath}.glyphsChecked`, errors);
    expectEqual(mask['pixelsChecked'], expectedGlyphs * 35, `${maskPath}.pixelsChecked`, errors);
    expectEqual(mask['mismatches'], 0, `${maskPath}.mismatches`, errors);
    if (!isPositiveInteger(mask['flippedMismatches'])) {
      errors.push(`${maskPath}.flippedMismatches must be a positive integer (vertical flip would mismatch)`);
    }
    if (!isPositiveInteger(mask['onPixels'])) errors.push(`${maskPath}.onPixels must be positive`);
    if (!isPositiveInteger(mask['offPixels'])) errors.push(`${maskPath}.offPixels must be positive`);
    if (!Array.isArray(mask['panelBackground']) || mask['panelBackground'].length !== 4) {
      errors.push(`${maskPath}.panelBackground must be an RGBA tuple`);
    }
  }
}

function validateTileLandmarks(value: unknown, path: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`);
    return;
  }
  for (const backend of ['webgpu', 'webgl2'] as const) {
    const landmarks = value[backend];
    const backendPath = `${path}.${backend}`;
    if (!isRecord(landmarks)) {
      errors.push(`${backendPath} must be an object`);
      continue;
    }
    expectTrue(landmarks['passed'], `${backendPath}.passed`, errors);
    expectEqual(landmarks['mismatches'], 0, `${backendPath}.mismatches`, errors);
    const samples = requireRecordField(landmarks, 'samples', backendPath, errors);
    if (samples !== null) {
      for (const id of [
        'water.top-wave',
        'water.bottom-deep',
        'building.roof',
        'building.wall',
        'building.door',
        'tree.canopy',
        'tree.trunk',
      ]) {
        const sample = samples[id];
        if (!isRecord(sample)) {
          errors.push(`${backendPath}.samples.${id} is missing`);
          continue;
        }
        expectTrue(sample['matches'], `${backendPath}.samples.${id}.matches`, errors);
        if (!Array.isArray(sample['expected']) || !Array.isArray(sample['actual'])) {
          errors.push(`${backendPath}.samples.${id} must include expected/actual RGBA tuples`);
        } else if (JSON.stringify(sample['expected']) !== JSON.stringify(sample['actual'])) {
          errors.push(`${backendPath}.samples.${id} actual pixel must equal expected`);
        }
      }
    }
  }
}

function validateCharacterSnapshot(
  value: unknown,
  path: string,
  errors: string[],
  expectedFrame?: number,
  expectedClip?: string,
): void {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`);
    return;
  }
  const anim = requireRecordField(value, 'anim', path, errors);
  if (anim !== null) {
    if (expectedFrame !== undefined) expectEqual(anim['frameIndex'], expectedFrame, `${path}.anim.frameIndex`, errors);
    if (expectedClip !== undefined) expectEqual(anim['clip'], expectedClip, `${path}.anim.clip`, errors);
    if (!isNonNegativeInteger(anim['frameIndex'])) errors.push(`${path}.anim.frameIndex must be a non-negative integer`);
    if (typeof anim['clip'] !== 'string') errors.push(`${path}.anim.clip must be a string`);
    if (!isNonNegativeNumber(anim['elapsedMs'])) errors.push(`${path}.anim.elapsedMs must be non-negative`);
    if (!isNonNegativeInteger(anim['completedLoops'])) errors.push(`${path}.anim.completedLoops must be a non-negative integer`);
    if (typeof anim['playing'] !== 'boolean') errors.push(`${path}.anim.playing must be boolean`);
    if (!isRecord(anim['uvRect'])) errors.push(`${path}.anim.uvRect must be an object`);
  }
  expectTrue(value['usedToSprite'], `${path}.usedToSprite`, errors);
  if (!isRecord(value['grid']) || !isRecord(value['world'])) errors.push(`${path} must include grid/world positions`);
  if (typeof value['footY'] !== 'number') errors.push(`${path}.footY must be a number`);
  if (!isRecord(value['uvRect'])) errors.push(`${path}.uvRect must be an object`);
}

function validateStageState(stage: Record<string, unknown>, name: string, path: string, errors: string[]): void {
  const state = requireRecordField(stage, 'state', path, errors);
  if (state === null) return;
  const prefix = `${path}.state`;
  const hud = requireRecordField(state, 'hud', prefix, errors);
  for (const char of ['hero', 'elder', 'bandit', 'herbalist'] as const) {
    if (!isRecord(state['characters']) || !isRecord(state['characters'][char])) {
      errors.push(`${prefix}.characters.${char} must be an object`);
    }
  }
  if (name === 'world') {
    validateCharacterSnapshot(state['hero'], `${prefix}.hero`, errors, 0, 'idle');
    if (hud !== null) {
      expectEqual(hud['line1'], 'HP 60/60  MP 24/24  Gold 10  Lv 1  EXP 0', `${prefix}.hud.line1`, errors);
      expectEqual(hud['line2'], 'Quest: none', `${prefix}.hud.line2`, errors);
      expectEqual(hud['questStatus'], 'inactive', `${prefix}.hud.questStatus`, errors);
    }
    validateTileLandmarks(stage['tileLandmarks'], `${path}.tileLandmarks`, errors);
    return;
  }
  if (name === 'walk') {
    validateCharacterSnapshot(state['hero'], `${prefix}.hero`, errors, 3, 'walk');
    const walk = requireRecordField(state, 'walk', prefix, errors);
    if (walk !== null) {
      expectEqual(walk['tick'], 5, `${prefix}.walk.tick`, errors);
      expectEqual(walk['totalTicks'], 12, `${prefix}.walk.totalTicks`, errors);
      expectEqual(walk['tickMs'], 80, `${prefix}.walk.tickMs`, errors);
      expectEqual(walk['step'], 3, `${prefix}.walk.step`, errors);
      expectEqual(walk['totalSteps'], 6, `${prefix}.walk.totalSteps`, errors);
      expectEqual(walk['advanceMs'], 400, `${prefix}.walk.advanceMs`, errors);
      if (!isRecord(walk['grid']) || walk['grid']['x'] !== 2.5 || walk['grid']['y'] !== 0) {
        errors.push(`${prefix}.walk.grid must be { x: 2.5, y: 0 }`);
      }
      if (!isRecord(walk['world']) || walk['world']['x'] !== 184 || walk['world']['y'] !== 60) {
        errors.push(`${prefix}.walk.world must be { x: 184, y: 60 } (isometric midpoint)`);
      }
    }
    if (hud !== null) {
      expectEqual(hud['line2'], 'Quest: none  Walk 3/6', `${prefix}.hud.line2`, errors);
    }
    return;
  }
  if (name === 'dialogue-partial') {
    validateCharacterSnapshot(state['hero'], `${prefix}.hero`, errors, 1, 'idle');
    const typewriter = requireRecordField(state, 'typewriter', prefix, errors);
    if (typewriter !== null) {
      expectEqual(typewriter['visibleChars'], 21, `${prefix}.typewriter.visibleChars`, errors);
      expectEqual(typewriter['totalChars'], 70, `${prefix}.typewriter.totalChars`, errors);
      expectEqual(typewriter['visibleText'], 'Elder: Bandits stole ', `${prefix}.typewriter.visibleText`, errors);
      expectEqual(typewriter['isComplete'], false, `${prefix}.typewriter.isComplete`, errors);
      expectEqual(typewriter['progress'], 0.3, `${prefix}.typewriter.progress`, errors);
    }
    const rpgDialogue = requireRecordField(state, 'rpgDialogue', prefix, errors);
    if (rpgDialogue !== null) {
      expectTrue(rpgDialogue['active'], `${prefix}.rpgDialogue.active`, errors);
      expectEqual(rpgDialogue['nodeId'], 'start', `${prefix}.rpgDialogue.nodeId`, errors);
      expectEqual(rpgDialogue['speaker'], 'Elder', `${prefix}.rpgDialogue.speaker`, errors);
      expectEqual(rpgDialogue['visibleChars'], 21, `${prefix}.rpgDialogue.visibleChars`, errors);
      expectEqual(rpgDialogue['textComplete'], false, `${prefix}.rpgDialogue.textComplete`, errors);
      expectEqual(rpgDialogue['awaitingChoice'], false, `${prefix}.rpgDialogue.awaitingChoice`, errors);
    }
    const panel = requireRecordField(state, 'dialoguePanel', prefix, errors);
    if (panel !== null) {
      expectEqual(panel['mainLines'], 1, `${prefix}.dialoguePanel.mainLines`, errors);
      expectEqual(panel['choicesLines'], 0, `${prefix}.dialoguePanel.choicesLines`, errors);
    }
    if (hud !== null) expectEqual(hud['line2'], 'Quest: none', `${prefix}.hud.line2`, errors);
    validateTextOrientation(stage['textOrientation'], `${path}.textOrientation`, 18, errors);
    return;
  }
  if (name === 'dialogue-full') {
    const typewriter = requireRecordField(state, 'typewriter', prefix, errors);
    if (typewriter !== null) {
      expectEqual(typewriter['visibleChars'], 57, `${prefix}.typewriter.visibleChars`, errors);
      expectEqual(typewriter['totalChars'], 57, `${prefix}.typewriter.totalChars`, errors);
      expectEqual(typewriter['isComplete'], true, `${prefix}.typewriter.isComplete`, errors);
      expectEqual(typewriter['progress'], 1, `${prefix}.typewriter.progress`, errors);
    }
    const rpgDialogue = requireRecordField(state, 'rpgDialogue', prefix, errors);
    if (rpgDialogue !== null) {
      expectTrue(rpgDialogue['active'], `${prefix}.rpgDialogue.active`, errors);
      expectEqual(rpgDialogue['nodeId'], 'offer', `${prefix}.rpgDialogue.nodeId`, errors);
      expectEqual(rpgDialogue['visibleChars'], 57, `${prefix}.rpgDialogue.visibleChars`, errors);
      expectEqual(rpgDialogue['textComplete'], true, `${prefix}.rpgDialogue.textComplete`, errors);
      expectEqual(rpgDialogue['awaitingChoice'], true, `${prefix}.rpgDialogue.awaitingChoice`, errors);
      const choices = rpgDialogue['choices'];
      if (!Array.isArray(choices) || choices.length !== 2) {
        errors.push(`${prefix}.rpgDialogue.choices must have 2 entries`);
      } else {
        for (const [index, expectedText] of ['Accept', 'Decline'].entries()) {
          const choice = choices[index];
          if (!isRecord(choice)) {
            errors.push(`${prefix}.rpgDialogue.choices[${index}] must be an object`);
            continue;
          }
          expectEqual(choice['index'], index, `${prefix}.rpgDialogue.choices[${index}].index`, errors);
          expectEqual(choice['text'], expectedText, `${prefix}.rpgDialogue.choices[${index}].text`, errors);
          expectTrue(choice['enabled'], `${prefix}.rpgDialogue.choices[${index}].enabled`, errors);
        }
      }
    }
    const panel = requireRecordField(state, 'dialoguePanel', prefix, errors);
    if (panel !== null) {
      expectEqual(panel['mainLines'], 2, `${prefix}.dialoguePanel.mainLines`, errors);
      expectEqual(panel['choicesLines'], 1, `${prefix}.dialoguePanel.choicesLines`, errors);
      expectEqual(panel['mainGlyphs'], 47, `${prefix}.dialoguePanel.mainGlyphs`, errors);
      expectEqual(panel['choicesGlyphs'], 17, `${prefix}.dialoguePanel.choicesGlyphs`, errors);
    }
    if (hud !== null) expectEqual(hud['line2'], 'Quest: none', `${prefix}.hud.line2`, errors);
    validateTextOrientation(stage['textOrientation'], `${path}.textOrientation`, 47, errors);
    return;
  }
  if (name === 'combat') {
    const combat = requireRecordField(state, 'combat', prefix, errors);
    if (combat !== null) {
      expectEqual(combat['round'], 5, `${prefix}.combat.round`, errors);
      expectEqual(combat['currentActorId'], 'hero', `${prefix}.combat.currentActorId`, errors);
      expectEqual(combat['status'], 'active', `${prefix}.combat.status`, errors);
      expectEqual(combat['actionsApplied'], 8, `${prefix}.combat.actionsApplied`, errors);
      expectEqual(combat['logLine'], 'Bandit used Fierce Chop! -7 HP', `${prefix}.combat.logLine`, errors);
      const bandit = combat['bandit'];
      if (!isRecord(bandit)) errors.push(`${prefix}.combat.bandit must be an object`);
      else {
        expectEqual(bandit['name'], 'Bandit', `${prefix}.combat.bandit.name`, errors);
        expectEqual(bandit['hp'], 14, `${prefix}.combat.bandit.hp`, errors);
        expectEqual(bandit['maxHp'], 34, `${prefix}.combat.bandit.maxHp`, errors);
      }
      const hero = combat['hero'];
      if (!isRecord(hero)) errors.push(`${prefix}.combat.hero must be an object`);
      else {
        expectEqual(hero['hp'], 46, `${prefix}.combat.hero.hp`, errors);
        expectEqual(hero['mp'], 21, `${prefix}.combat.hero.mp`, errors);
        expectEqual(hero['maxHp'], 60, `${prefix}.combat.hero.maxHp`, errors);
        expectEqual(hero['maxMp'], 24, `${prefix}.combat.hero.maxMp`, errors);
      }
    }
    if (hud !== null) {
      expectEqual(hud['line2'], 'Quest: Bandit Trouble  Defeat 0/1  Ask 0/1', `${prefix}.hud.line2`, errors);
    }
    return;
  }
  if (name === 'reward') {
    const result = requireRecordField(state, 'combatResult', prefix, errors);
    if (result !== null) {
      expectEqual(result['status'], 'victory', `${prefix}.combatResult.status`, errors);
      expectEqual(result['playerHp'], 42, `${prefix}.combatResult.playerHp`, errors);
      expectEqual(result['playerMp'], 21, `${prefix}.combatResult.playerMp`, errors);
      const rewards = result['rewards'];
      if (!isRecord(rewards)) errors.push(`${prefix}.combatResult.rewards must be an object`);
      else {
        expectEqual(rewards['exp'], 50, `${prefix}.combatResult.rewards.exp`, errors);
        expectEqual(rewards['gold'], 30, `${prefix}.combatResult.rewards.gold`, errors);
        if (!Array.isArray(rewards['items']) || rewards['items'].length !== 2) {
          errors.push(`${prefix}.combatResult.rewards.items must have 2 entries`);
        } else {
          const first = rewards['items'][0];
          const second = rewards['items'][1];
          if (!isRecord(first) || first['itemId'] !== 'iron-sword' || first['quantity'] !== 1) {
            errors.push(`${prefix}.combatResult.rewards.items[0] must be iron-sword x1`);
          }
          if (!isRecord(second) || second['itemId'] !== 'healing-salve' || second['quantity'] !== 2) {
            errors.push(`${prefix}.combatResult.rewards.items[1] must be healing-salve x2`);
          }
        }
      }
    }
    if (hud !== null) {
      expectEqual(hud['line1'], 'HP 42/60  MP 21/24  Gold 40  Lv 1  EXP 50', `${prefix}.hud.line1`, errors);
      expectEqual(hud['line2'], 'Quest: Bandit Trouble  Defeat 1/1  Ask 0/1', `${prefix}.hud.line2`, errors);
    }
    const panel = requireRecordField(state, 'rewardPanel', prefix, errors);
    if (panel !== null) {
      expectEqual(panel['victoryLine'], 'Victory! +50 EXP +30 Gold', `${prefix}.rewardPanel.victoryLine`, errors);
      expectEqual(panel['questLine'], 'Quest: Bandit Trouble  Defeat 1/1', `${prefix}.rewardPanel.questLine`, errors);
      expectEqual(panel['itemsLine'], 'Got Iron Sword x1, Healing Salve x2', `${prefix}.rewardPanel.itemsLine`, errors);
    }
  }
}

function validateStage(value: unknown, index: number, errors: string[]): Record<string, unknown> | null {
  const path = `stages[${index}]`;
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`);
    return null;
  }
  const expectedName = STAGE_NAMES[index];
  expectEqual(value['name'], expectedName, `${path}.name`, errors);
  if (!isNonEmptyString(value['description'])) errors.push(`${path}.description must be a non-empty string`);
  if (!isNonNegativeNumber(value['advanceMs'])) errors.push(`${path}.advanceMs must be non-negative`);
  if (!isNonNegativeNumber(value['renderedAtMs'])) errors.push(`${path}.renderedAtMs must be non-negative`);
  expectTrue(value['statsValid'], `${path}.statsValid`, errors);
  expectTrue(value['graphValid'], `${path}.graphValid`, errors);
  expectTrue(value['tileStatsValid'], `${path}.tileStatsValid`, errors);
  const expected = requireRecordField(value, 'expected', path, errors);
  if (expected === null) return value;
  expectEqual(expected['tileSprites'], 51, `${path}.expected.tileSprites`, errors);
  for (const key of ['sprites', 'glyphs', 'uiSprites', 'characters'] as const) {
    if (!isPositiveInteger(expected[key])) errors.push(`${path}.expected.${key} must be a positive integer`);
  }
  if (!isPositiveInteger(expected['characters'])) return value;
  const expectedCharacters = nameToCharacters(String(value['name']));
  expectEqual(expected['characters'], expectedCharacters, `${path}.expected.characters`, errors);
  const computedSprites =
    (typeof expected['tileSprites'] === 'number' ? expected['tileSprites'] : 0) +
    (typeof expected['characters'] === 'number' ? expected['characters'] : 0) +
    (typeof expected['uiSprites'] === 'number' ? expected['uiSprites'] : 0) +
    (typeof expected['glyphs'] === 'number' ? expected['glyphs'] : 0);
  expectEqual(expected['sprites'], computedSprites, `${path}.expected.sprites`, errors);

  let webgpuHash: string | null = null;
  let webgl2Hash: string | null = null;
  for (const backend of ['webgpu', 'webgl2'] as const) {
    const entry = requireRecordField(value, backend, path, errors);
    if (entry === null) continue;
    const entryPath = `${path}.${backend}`;
    if (!isHexHash(entry['hash'])) errors.push(`${entryPath}.hash must be a 16-hex string`);
    else if (backend === 'webgpu') webgpuHash = entry['hash'];
    else webgl2Hash = entry['hash'];
    expectEqual(entry['width'], 320, `${entryPath}.width`, errors);
    expectEqual(entry['height'], 180, `${entryPath}.height`, errors);
    expectEqual(entry['bytes'], 320 * 180 * 4, `${entryPath}.bytes`, errors);
    expectEqual(entry['glyphs'], expected['glyphs'], `${entryPath}.glyphs`, errors);
    expectEqual(entry['uiSprites'], expected['uiSprites'], `${entryPath}.uiSprites`, errors);
    expectEqual(entry['characters'], expected['characters'], `${entryPath}.characters`, errors);
    validateSceneStats(entry['sceneStats'], expected['sprites'] as number, `${entryPath}.sceneStats`, errors);
    validatePresentStats(entry['presentStats'], `${entryPath}.presentStats`, errors);
    validateTileStats(entry['tileStats'], `${entryPath}.tileStats`, errors);
    validateGraph(entry['graph'], `${entryPath}.graph`, errors);
  }
  const webgpu = requireRecordField(value, 'webgpu', path, errors);
  const webgl2 = requireRecordField(value, 'webgl2', path, errors);
  if (webgpu !== null && webgl2 !== null) {
    if (JSON.stringify(webgpu['sceneStats']) !== JSON.stringify(webgl2['sceneStats'])) {
      errors.push(`${path}: WebGPU and WebGL2 sceneStats must be identical`);
    }
    if (JSON.stringify(webgpu['tileStats']) !== JSON.stringify(webgl2['tileStats'])) {
      errors.push(`${path}: WebGPU and WebGL2 tileStats must be identical`);
    }
  }
  if (webgpuHash !== null && webgl2Hash !== null) {
    validateComparison(value['comparison'], `${path}.comparison`, errors, {
      actual: webgpuHash,
      expected: webgl2Hash,
    });
    validatePresentComparison(value['presentComparison'], `${path}.presentComparison`, errors, webgl2Hash);
  }
  validateStageState(value, String(value['name']), path, errors);
  return value;
}

function nameToCharacters(name: string): number {
  return name === 'reward' ? 3 : 4;
}

function validateStageList(value: unknown, errors: string[], prefix = 'stages'): void {
  if (!Array.isArray(value)) {
    errors.push(`${prefix} must be an array`);
    return;
  }
  if (value.length !== STAGE_NAMES.length) {
    errors.push(`${prefix} must contain ${STAGE_NAMES.length} stages (got ${value.length})`);
  }
  value.forEach((stage, index) => {
    validateStage(stage, index, errors);
  });
  const webgpuHashes = value
    .map((stage) => (isRecord(stage) && isRecord(stage['webgpu']) ? stage['webgpu']['hash'] : null))
    .filter((hash): hash is string => typeof hash === 'string');
  const webgl2Hashes = value
    .map((stage) => (isRecord(stage) && isRecord(stage['webgl2']) ? stage['webgl2']['hash'] : null))
    .filter((hash): hash is string => typeof hash === 'string');
  if (new Set(webgpuHashes).size !== STAGE_NAMES.length) {
    errors.push(`${prefix}: all ${STAGE_NAMES.length} WebGPU stage hashes must be distinct`);
  }
  if (new Set(webgl2Hashes).size !== STAGE_NAMES.length) {
    errors.push(`${prefix}: all ${STAGE_NAMES.length} WebGL2 stage hashes must be distinct`);
  }
}

function validateStageDifferences(value: unknown, errors: string[], prefix = 'stageDifferences'): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  const thresholds = requireRecordField(value, 'thresholds', prefix, errors);
  let minMismatchThreshold = 0;
  let minDeltaThreshold = 16;
  if (thresholds !== null) {
    if (!isPositiveInteger(thresholds['minMismatchPixels'])) {
      errors.push(`${prefix}.thresholds.minMismatchPixels must be a positive integer`);
    } else {
      minMismatchThreshold = thresholds['minMismatchPixels'];
    }
    if (!isPositiveInteger(thresholds['minMaxChannelDelta']) || thresholds['minMaxChannelDelta'] < 16) {
      errors.push(`${prefix}.thresholds.minMaxChannelDelta must be an integer >= 16`);
    } else {
      minDeltaThreshold = thresholds['minMaxChannelDelta'];
    }
  }
  const pairs = value['pairs'];
  if (!Array.isArray(pairs)) {
    errors.push(`${prefix}.pairs must be an array`);
    return;
  }
  if (pairs.length !== 15) errors.push(`${prefix}.pairs must contain all 15 stage pairs (got ${pairs.length})`);
  const seenPairs = new Set<string>();
  let minMismatch = Number.POSITIVE_INFINITY;
  let minDelta = Number.POSITIVE_INFINITY;
  let consecutive = 0;
  const hashes = new Map<string, string>();
  pairs.forEach((pair, index) => {
    const pairPath = `${prefix}.pairs[${index}]`;
    if (!isRecord(pair)) {
      errors.push(`${pairPath} must be an object`);
      return;
    }
    const a = pair['a'];
    const b = pair['b'];
    if (typeof a !== 'string' || typeof b !== 'string') {
      errors.push(`${pairPath} must have string a/b`);
      return;
    }
    const key = `${a}|${b}`;
    if (seenPairs.has(key)) errors.push(`${prefix}.pairs has duplicate pair ${key}`);
    seenPairs.add(key);
    if (pair['consecutive'] === true) consecutive += 1;
    expectTrue(pair['passed'], `${pairPath}.passed`, errors);
    expectTrue(pair['hashesDiffer'], `${pairPath}.hashesDiffer`, errors);
    if (!isPositiveInteger(pair['mismatchPixels'])) {
      errors.push(`${pairPath}.mismatchPixels must be positive`);
    } else {
      if (pair['mismatchPixels'] < minMismatchThreshold) {
        errors.push(`${pairPath}.mismatchPixels (${pair['mismatchPixels']}) must be >= threshold ${minMismatchThreshold}`);
      }
      minMismatch = Math.min(minMismatch, pair['mismatchPixels']);
    }
    if (!isNonNegativeInteger(pair['maxChannelDelta'])) {
      errors.push(`${pairPath}.maxChannelDelta must be a non-negative integer`);
    } else {
      if (pair['maxChannelDelta'] < minDeltaThreshold) {
        errors.push(`${pairPath}.maxChannelDelta (${pair['maxChannelDelta']}) must be >= ${minDeltaThreshold}`);
      }
      minDelta = Math.min(minDelta, pair['maxChannelDelta']);
    }
    if (!isHexHash(pair['hashA']) || !isHexHash(pair['hashB'])) {
      errors.push(`${pairPath}.hashA/hashB must be 16-hex hashes`);
    } else {
      if (pair['hashA'] === pair['hashB']) errors.push(`${pairPath}.hashA must differ from hashB`);
      hashes.set(a, pair['hashA']);
      hashes.set(b, pair['hashB']);
    }
  });
  if (consecutive !== STAGE_NAMES.length - 1) {
    errors.push(`${prefix}: expected ${STAGE_NAMES.length - 1} consecutive pairs, got ${consecutive}`);
  }
  const expectedPairs = (STAGE_NAMES.length * (STAGE_NAMES.length - 1)) / 2;
  if (pairs.length === 15 && seenPairs.size !== expectedPairs) {
    errors.push(`${prefix}.pairs must cover every unordered stage pair exactly once`);
  }
  expectEqual(value['minMismatchPixels'], minMismatch === Number.POSITIVE_INFINITY ? null : minMismatch, `${prefix}.minMismatchPixels`, errors);
  expectEqual(value['minMaxChannelDelta'], minDelta === Number.POSITIVE_INFINITY ? null : minDelta, `${prefix}.minMaxChannelDelta`, errors);
  expectEqual(value['webgpuUniqueHashes'], STAGE_NAMES.length, `${prefix}.webgpuUniqueHashes`, errors);
  expectEqual(value['webgl2UniqueHashes'], STAGE_NAMES.length, `${prefix}.webgl2UniqueHashes`, errors);
  expectTrue(value['allPairsDiffer'], `${prefix}.allPairsDiffer`, errors);
  if (hashes.size !== STAGE_NAMES.length) {
    errors.push(`${prefix}.pairs hashes must cover all ${STAGE_NAMES.length} stages`);
  }
}

function validateAnimation(value: unknown, errors: string[], prefix = 'animation'): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  const heroIdle = requireRecordField(value, 'heroIdle', prefix, errors);
  if (heroIdle !== null) {
    expectEqual(heroIdle['worldFrame'], 0, `${prefix}.heroIdle.worldFrame`, errors);
    expectEqual(heroIdle['dialoguePartialFrame'], 1, `${prefix}.heroIdle.dialoguePartialFrame`, errors);
    expectTrue(heroIdle['frameChanged'], `${prefix}.heroIdle.frameChanged`, errors);
    expectTrue(heroIdle['usedToSprite'], `${prefix}.heroIdle.usedToSprite`, errors);
  }
  const heroWalk = requireRecordField(value, 'heroWalk', prefix, errors);
  if (heroWalk !== null) {
    expectEqual(heroWalk['totalTicks'], 12, `${prefix}.heroWalk.totalTicks`, errors);
    expectEqual(heroWalk['tickMs'], 80, `${prefix}.heroWalk.tickMs`, errors);
    expectEqual(heroWalk['stageTick'], 5, `${prefix}.heroWalk.stageTick`, errors);
    const framesVisited = heroWalk['framesVisited'];
    if (!Array.isArray(framesVisited) || framesVisited.length !== 4) {
      errors.push(`${prefix}.heroWalk.framesVisited must list all 4 walk frames`);
    } else {
      for (let frame = 0; frame < 4; frame += 1) {
        if (framesVisited[frame] !== frame) {
          errors.push(`${prefix}.heroWalk.framesVisited[${frame}] must be ${frame}`);
        }
      }
    }
    if (!isPositiveInteger(heroWalk['changedFrames'])) {
      errors.push(`${prefix}.heroWalk.changedFrames must be a positive integer`);
    }
    expectTrue(heroWalk['finalMatchesMove'], `${prefix}.heroWalk.finalMatchesMove`, errors);
    const finalGrid = heroWalk['finalGrid'];
    if (!isRecord(finalGrid) || finalGrid['x'] !== 4 || finalGrid['y'] !== 2) {
      errors.push(`${prefix}.heroWalk.finalGrid must be { x: 4, y: 2 }`);
    }
    if (!isIntInRange(heroWalk['finalHeroFrame'], 0, 3)) {
      errors.push(`${prefix}.heroWalk.finalHeroFrame must be 0..3`);
    }
    if (!isPositiveInteger(heroWalk['finalHeroLoops'])) {
      errors.push(`${prefix}.heroWalk.finalHeroLoops must be positive`);
    }
    const ticks = heroWalk['ticks'];
    if (!Array.isArray(ticks) || ticks.length !== 12) {
      errors.push(`${prefix}.heroWalk.ticks must contain 12 tick entries`);
    } else {
      const last = ticks[11];
      if (!isRecord(last) || last['tick'] !== 12 || last['totalAdvanceMs'] !== 960) {
        errors.push(`${prefix}.heroWalk.ticks[11] must be tick 12 with totalAdvanceMs 960`);
      }
    }
    const stageTickRecord = heroWalk['stageTickRecord'];
    if (!isRecord(stageTickRecord)) {
      errors.push(`${prefix}.heroWalk.stageTickRecord must be an object`);
    } else {
      expectEqual(stageTickRecord['tick'], 5, `${prefix}.heroWalk.stageTickRecord.tick`, errors);
      expectEqual(stageTickRecord['clip'], 'walk', `${prefix}.heroWalk.stageTickRecord.clip`, errors);
      expectEqual(stageTickRecord['frameIndex'], 3, `${prefix}.heroWalk.stageTickRecord.frameIndex`, errors);
      expectEqual(stageTickRecord['totalAdvanceMs'], 400, `${prefix}.heroWalk.stageTickRecord.totalAdvanceMs`, errors);
    }
    const secondWalkTicks = heroWalk['secondWalkTicks'];
    if (!Array.isArray(secondWalkTicks) || secondWalkTicks.length !== 6) {
      errors.push(`${prefix}.heroWalk.secondWalkTicks must contain 6 tick entries`);
    }
  }
  if (!isPositiveInteger(value['logEntries'])) errors.push(`${prefix}.logEntries must be positive`);
  if (!isPositiveInteger(value['advanceMs'])) errors.push(`${prefix}.advanceMs must be positive`);
  const clips = requireRecordField(value, 'clips', prefix, errors);
  if (clips !== null) {
    const hero = clips['hero'];
    if (!isRecord(hero) || !isRecord(hero['idle']) || !isRecord(hero['walk'])) {
      errors.push(`${prefix}.clips.hero must describe idle + walk`);
    } else {
      expectEqual(hero['idle']['frames'], 2, `${prefix}.clips.hero.idle.frames`, errors);
      expectEqual(hero['walk']['frames'], 4, `${prefix}.clips.hero.walk.frames`, errors);
    }
  }
  if (!Array.isArray(value['timeline']) || value['timeline'].length !== 12) {
    errors.push(`${prefix}.timeline must contain the 12 walk stage ticks`);
  }
}

function validateTypewriter(value: unknown, errors: string[], prefix = 'typewriter'): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  const partial = requireRecordField(value, 'partial', prefix, errors);
  if (partial !== null) {
    expectEqual(partial['totalChars'], 70, `${prefix}.partial.totalChars`, errors);
    expectEqual(partial['visibleChars'], 21, `${prefix}.partial.visibleChars`, errors);
    expectEqual(partial['visibleText'], 'Elder: Bandits stole ', `${prefix}.partial.visibleText`, errors);
    expectEqual(partial['isComplete'], false, `${prefix}.partial.isComplete`, errors);
    expectEqual(partial['progress'], 0.3, `${prefix}.partial.progress`, errors);
    expectEqual(partial['glyphs'], 18, `${prefix}.partial.glyphs`, errors);
    expectEqual(partial['layoutLines'], 1, `${prefix}.partial.layoutLines`, errors);
  }
  const full = requireRecordField(value, 'full', prefix, errors);
  if (full !== null) {
    expectEqual(full['nodeId'], 'offer', `${prefix}.full.nodeId`, errors);
    expectEqual(full['totalChars'], 57, `${prefix}.full.totalChars`, errors);
    expectEqual(full['visibleChars'], 57, `${prefix}.full.visibleChars`, errors);
    expectEqual(full['isComplete'], true, `${prefix}.full.isComplete`, errors);
    expectEqual(full['progress'], 1, `${prefix}.full.progress`, errors);
    expectEqual(full['glyphs'], 47, `${prefix}.full.glyphs`, errors);
    expectEqual(full['choicesGlyphs'], 17, `${prefix}.full.choicesGlyphs`, errors);
    expectEqual(full['choicesText'], '1. Accept   2. Decline', `${prefix}.full.choicesText`, errors);
    expectEqual(full['layoutLines'], 2, `${prefix}.full.layoutLines`, errors);
    expectEqual(full['choicesLayoutLines'], 1, `${prefix}.full.choicesLayoutLines`, errors);
  }
  const samples = value['samples'];
  if (!Array.isArray(samples) || samples.length !== 2) {
    errors.push(`${prefix}.samples must contain 2 entries`);
  } else {
    if (!isRecord(samples[0]) || samples[0]['anchor'] !== 'before-text') {
      errors.push(`${prefix}.samples[0].anchor must be "before-text"`);
    }
    if (!isRecord(samples[1]) || samples[1]['anchor'] !== 'offer-node' || samples[1]['awaitingChoice'] !== true) {
      errors.push(`${prefix}.samples[1] must be the completed offer node with awaitingChoice`);
    }
  }
  const rpgStates = value['rpgDialogueStates'];
  if (!Array.isArray(rpgStates) || rpgStates.length !== 2) {
    errors.push(`${prefix}.rpgDialogueStates must contain 2 entries`);
  }
  const control = requireRecordField(value, 'control', prefix, errors);
  if (control !== null) {
    expectTrue(control['identical'], `${prefix}.control.identical`, errors);
    const traceA = control['traceA'];
    const traceB = control['traceB'];
    if (!Array.isArray(traceA) || !Array.isArray(traceB) || traceA.length !== 4 || traceB.length !== 4) {
      errors.push(`${prefix}.control traces must contain 4 entries each`);
    } else {
      if (JSON.stringify(traceA) !== JSON.stringify(traceB)) {
        errors.push(`${prefix}.control traces must be identical`);
      }
      if (traceA[3] !== 57) errors.push(`${prefix}.control trace must end at 57 visible chars`);
      for (let index = 1; index < traceA.length; index += 1) {
        if (!(traceA[index] >= traceA[index - 1])) {
          errors.push(`${prefix}.control trace must be non-decreasing`);
        }
      }
    }
  }
  const logSamples = value['advanceLogTypewriterSamples'];
  if (!Array.isArray(logSamples) || logSamples.length !== 2) {
    errors.push(`${prefix}.advanceLogTypewriterSamples must contain 2 entries`);
  }
}

function validateRpg(value: unknown, errors: string[], prefix = 'rpg'): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  const localization = requireRecordField(value, 'localization', prefix, errors);
  if (localization !== null) {
    expectTrue(localization['businessSemanticsPreserved'], `${prefix}.localization.businessSemanticsPreserved`, errors);
  }
  const map = requireRecordField(value, 'map', prefix, errors);
  if (map !== null) {
    expectEqual(map['width'], 8, `${prefix}.map.width`, errors);
    expectEqual(map['height'], 6, `${prefix}.map.height`, errors);
    expectEqual(map['tilesCount'], 48, `${prefix}.map.tilesCount`, errors);
    expectStringSet(map['tileTypeIds'], ['grass', 'water', 'path'], `${prefix}.map.tileTypeIds`, errors);
    expectStringSet(
      map['markerIds'],
      ['village-elder', 'herbalist', 'bandit-camp', 'herb-field'],
      `${prefix}.map.markerIds`,
      errors,
    );
  }
  const exploration = requireRecordField(value, 'exploration', prefix, errors);
  if (exploration !== null) {
    const elder = exploration['moveToElder'];
    if (!isRecord(elder)) errors.push(`${prefix}.exploration.moveToElder must be an object`);
    else {
      expectEqual(elder['steps'], 6, `${prefix}.exploration.moveToElder.steps`, errors);
      expectTrue(elder['arrived'], `${prefix}.exploration.moveToElder.arrived`, errors);
      const finalPosition = elder['finalPosition'];
      if (!isRecord(finalPosition) || finalPosition['x'] !== 4 || finalPosition['y'] !== 2) {
        errors.push(`${prefix}.exploration.moveToElder.finalPosition must be { x: 4, y: 2 }`);
      }
      const path = elder['path'];
      if (!Array.isArray(path) || path.length !== 7) {
        errors.push(`${prefix}.exploration.moveToElder.path must have 7 points`);
      } else {
        const first = path[0];
        const last = path[6];
        if (!isRecord(first) || first['x'] !== 0 || first['y'] !== 0) {
          errors.push(`${prefix}.exploration.moveToElder.path must start at (0,0)`);
        }
        if (!isRecord(last) || last['x'] !== 4 || last['y'] !== 2) {
          errors.push(`${prefix}.exploration.moveToElder.path must end at (4,2)`);
        }
      }
      const reachedMarkers = elder['reachedMarkers'];
      if (!Array.isArray(reachedMarkers)) {
        errors.push(`${prefix}.exploration.moveToElder.reachedMarkers must be an array`);
      } else {
        const markerIds = reachedMarkers
          .map((marker) => (isRecord(marker) ? marker['id'] : null))
          .filter((id): id is string => typeof id === 'string');
        if (!markerIds.includes('village-elder')) {
          errors.push(`${prefix}.exploration.moveToElder.reachedMarkers must include village-elder`);
        }
      }
    }
    const walk = exploration['walk'];
    if (!isRecord(walk)) errors.push(`${prefix}.exploration.walk must be an object`);
    else {
      if (!Array.isArray(walk['framesVisited']) || walk['framesVisited'].length !== 4) {
        errors.push(`${prefix}.exploration.walk.framesVisited must list all 4 frames`);
      }
      if (!isPositiveInteger(walk['changedFrames'])) errors.push(`${prefix}.exploration.walk.changedFrames must be positive`);
      expectTrue(walk['finalMatchesMove'], `${prefix}.exploration.walk.finalMatchesMove`, errors);
      expectEqual(walk['ticks'], 12, `${prefix}.exploration.walk.ticks`, errors);
      expectEqual(walk['tickMs'], 80, `${prefix}.exploration.walk.tickMs`, errors);
    }
    const second = exploration['secondWalk'];
    if (!isRecord(second)) errors.push(`${prefix}.exploration.secondWalk must be an object`);
    else {
      expectEqual(second['steps'], 2, `${prefix}.exploration.secondWalk.steps`, errors);
      expectTrue(second['arrived'], `${prefix}.exploration.secondWalk.arrived`, errors);
      expectEqual(second['ticks'], 6, `${prefix}.exploration.secondWalk.ticks`, errors);
      const finalPosition = second['finalPosition'];
      if (!isRecord(finalPosition) || finalPosition['x'] !== 4 || finalPosition['y'] !== 4) {
        errors.push(`${prefix}.exploration.secondWalk.finalPosition must be { x: 4, y: 4 }`);
      }
      if (!Array.isArray(second['path']) || second['path'].length !== 3) {
        errors.push(`${prefix}.exploration.secondWalk.path must have 3 points`);
      }
    }
  }
  const dialogue = requireRecordField(value, 'dialogue', prefix, errors);
  if (dialogue !== null) {
    expectEqual(dialogue['graphId'], 'elder-dialogue', `${prefix}.dialogue.graphId`, errors);
    expectExactStringArray(
      dialogue['nodesVisited'],
      ['start', 'offer', 'accept'],
      `${prefix}.dialogue.nodesVisited`,
      errors,
    );
    expectTrue(dialogue['finished'], `${prefix}.dialogue.finished`, errors);
    expectEqual(dialogue['endNodeId'], 'accept', `${prefix}.dialogue.endNodeId`, errors);
    expectTrue(dialogue['questAccepted'], `${prefix}.dialogue.questAccepted`, errors);
    const chosen = dialogue['chosen'];
    if (!isRecord(chosen)) errors.push(`${prefix}.dialogue.chosen must be an object`);
    else {
      expectEqual(chosen['nodeId'], 'offer', `${prefix}.dialogue.chosen.nodeId`, errors);
      expectEqual(chosen['choiceIndex'], 0, `${prefix}.dialogue.chosen.choiceIndex`, errors);
      expectEqual(chosen['choiceId'], 'accept', `${prefix}.dialogue.chosen.choiceId`, errors);
    }
    const partialView = dialogue['elderDialoguePartialView'];
    if (!isRecord(partialView)) errors.push(`${prefix}.dialogue.elderDialoguePartialView must be an object`);
    else {
      expectEqual(partialView['nodeId'], 'start', `${prefix}.dialogue.elderDialoguePartialView.nodeId`, errors);
      expectEqual(partialView['visibleChars'], 21, `${prefix}.dialogue.elderDialoguePartialView.visibleChars`, errors);
    }
    const dialogueVariables = dialogue['dialogueVariables'];
    if (!isRecord(dialogueVariables) || !isRecord(dialogueVariables['flags'])) {
      errors.push(`${prefix}.dialogue.dialogueVariables.flags must be an object`);
    } else {
      expectTrue(dialogueVariables['flags']['met_elder'], `${prefix}.dialogue.dialogueVariables.flags.met_elder`, errors);
    }
  }
  const combat = requireRecordField(value, 'combat', prefix, errors);
  if (combat !== null) {
    expectEqual(combat['encounterId'], 'bandit-camp', `${prefix}.combat.encounterId`, errors);
    expectEqual(combat['enemyId'], 'bandit', `${prefix}.combat.enemyId`, errors);
    expectExactStringArray(combat['order'], ['hero', 'bandit-camp'], `${prefix}.combat.order`, errors);
    expectEqual(combat['actionsTotal'], 11, `${prefix}.combat.actionsTotal`, errors);
    expectEqual(combat['actionsAtCombatStage'], 8, `${prefix}.combat.actionsAtCombatStage`, errors);
    expectEqual(combat['rounds'], 6, `${prefix}.combat.rounds`, errors);
    expectEqual(combat['status'], 'victory', `${prefix}.combat.status`, errors);
    const actions = combat['actions'];
    if (!Array.isArray(actions) || actions.length !== 11) {
      errors.push(`${prefix}.combat.actions must contain 11 action outcomes`);
    } else {
      const first = actions[0];
      if (!isRecord(first) || first['actorId'] !== 'hero' || first['actionType'] !== 'skill') {
        errors.push(`${prefix}.combat.actions[0] must be the hero swift-strike skill`);
      }
      const second = actions[1];
      if (!isRecord(second) || second['actorId'] !== 'bandit-camp') {
        errors.push(`${prefix}.combat.actions[1] must be the enemy action`);
      }
      const last = actions[10];
      if (!isRecord(last) || last['actorId'] !== 'hero' || last['status'] !== 'victory') {
        errors.push(`${prefix}.combat.actions[10] must be the hero's finishing attack with status victory`);
      }
      const tenth = actions[9];
      if (!isRecord(tenth) || tenth['actorId'] !== 'bandit-camp') {
        errors.push(`${prefix}.combat.actions[9] must be the final enemy action`);
      }
    }
    const damage = combat['heroDamageDealt'];
    if (!Array.isArray(damage) || damage.length !== 4) {
      errors.push(`${prefix}.combat.heroDamageDealt must list 4 hero damage events`);
    } else {
      const sum = damage.reduce((total, value) => total + (typeof value === 'number' ? value : 0), 0);
      if (sum !== 36) errors.push(`${prefix}.combat.heroDamageDealt must sum to 36 (got ${sum})`);
    }
  }
  const rewards = requireRecordField(value, 'rewards', prefix, errors);
  if (rewards !== null) {
    expectEqual(rewards['exp'], 50, `${prefix}.rewards.exp`, errors);
    expectEqual(rewards['gold'], 30, `${prefix}.rewards.gold`, errors);
    expectEqual(rewards['endedPlayerHp'], 42, `${prefix}.rewards.endedPlayerHp`, errors);
    expectEqual(rewards['endedPlayerMp'], 21, `${prefix}.rewards.endedPlayerMp`, errors);
    if (!Array.isArray(rewards['items']) || rewards['items'].length !== 2) {
      errors.push(`${prefix}.rewards.items must have 2 entries`);
    } else {
      const first = rewards['items'][0];
      const second = rewards['items'][1];
      if (!isRecord(first) || first['itemId'] !== 'iron-sword' || first['quantity'] !== 1) {
        errors.push(`${prefix}.rewards.items[0] must be iron-sword x1`);
      }
      if (!isRecord(second) || second['itemId'] !== 'healing-salve' || second['quantity'] !== 2) {
        errors.push(`${prefix}.rewards.items[1] must be healing-salve x2`);
      }
    }
    if (!Array.isArray(rewards['levelUps']) || rewards['levelUps'].length !== 0) {
      errors.push(`${prefix}.rewards.levelUps must be empty`);
    }
    const deltas = rewards['questDeltas'];
    if (!Array.isArray(deltas) || deltas.length !== 1) {
      errors.push(`${prefix}.rewards.questDeltas must contain 1 delta`);
    } else {
      const delta = deltas[0];
      if (
        !isRecord(delta) ||
        delta['questId'] !== 'bandit-trouble' ||
        delta['objectiveId'] !== 'defeat-bandit' ||
        delta['progress'] !== 1 ||
        delta['target'] !== 1
      ) {
        errors.push(`${prefix}.rewards.questDeltas[0] must be bandit-trouble/defeat-bandit 1/1`);
      }
    }
  }
  const quest = requireRecordField(value, 'quest', prefix, errors);
  if (quest !== null) {
    expectEqual(quest['id'], 'bandit-trouble', `${prefix}.quest.id`, errors);
    expectEqual(quest['title'], 'Bandit Trouble', `${prefix}.quest.title`, errors);
    expectEqual(quest['status'], 'active', `${prefix}.quest.status`, errors);
    expectEqual(quest['rewardClaimed'], false, `${prefix}.quest.rewardClaimed`, errors);
    const progress = quest['progress'];
    if (!isRecord(progress) || progress['defeat-bandit'] !== 1 || progress['consult-herbalist'] !== 0) {
      errors.push(`${prefix}.quest.progress must be { defeat-bandit: 1, consult-herbalist: 0 }`);
    }
  }
  const player = requireRecordField(value, 'player', prefix, errors);
  if (player !== null) {
    expectEqual(player['hp'], 42, `${prefix}.player.hp`, errors);
    expectEqual(player['mp'], 21, `${prefix}.player.mp`, errors);
    expectEqual(player['maxHp'], 60, `${prefix}.player.maxHp`, errors);
    expectEqual(player['maxMp'], 24, `${prefix}.player.maxMp`, errors);
    expectEqual(player['gold'], 40, `${prefix}.player.gold`, errors);
    expectEqual(player['exp'], 50, `${prefix}.player.exp`, errors);
    expectEqual(player['level'], 1, `${prefix}.player.level`, errors);
  }
  const inventory = requireRecordField(value, 'inventory', prefix, errors);
  if (inventory !== null) {
    expectEqual(inventory['slotCount'], 3, `${prefix}.inventory.slotCount`, errors);
    const counts = inventory['counts'];
    if (
      !isRecord(counts) ||
      counts['cloth-robe'] !== 1 ||
      counts['healing-salve'] !== 3 ||
      counts['iron-sword'] !== 1
    ) {
      errors.push(`${prefix}.inventory.counts must be { cloth-robe: 1, healing-salve: 3, iron-sword: 1 }`);
    }
  }
  const flags = value['worldFlags'];
  if (!isRecord(flags)) errors.push(`${prefix}.worldFlags must be an object`);
  else {
    expectTrue(flags['defeated:bandit-camp'], `${prefix}.worldFlags.defeated:bandit-camp`, errors);
  }
  const stageCombat = requireRecordField(value, 'stageCombat', prefix, errors);
  if (stageCombat !== null) {
    expectEqual(stageCombat['actionsApplied'], 8, `${prefix}.stageCombat.actionsApplied`, errors);
    expectEqual(stageCombat['round'], 5, `${prefix}.stageCombat.round`, errors);
    expectEqual(stageCombat['status'], 'active', `${prefix}.stageCombat.status`, errors);
    const bandit = stageCombat['bandit'];
    if (!isRecord(bandit) || bandit['name'] !== 'Bandit' || bandit['hp'] !== 14 || bandit['maxHp'] !== 34) {
      errors.push(`${prefix}.stageCombat.bandit must be Bandit 14/34`);
    }
    const hero = stageCombat['hero'];
    if (!isRecord(hero) || hero['hp'] !== 46 || hero['mp'] !== 21) {
      errors.push(`${prefix}.stageCombat.hero must be { hp: 46, mp: 21 }`);
    }
    if (!isNonEmptyString(stageCombat['logLine']) || !(stageCombat['logLine'] as string).includes('-7 HP')) {
      errors.push(`${prefix}.stageCombat.logLine must include -7 HP`);
    }
    if (!Array.isArray(stageCombat['actions']) || stageCombat['actions'].length !== 8) {
      errors.push(`${prefix}.stageCombat.actions must contain 8 action outcomes`);
    }
  }
}

function validateScreenshot(value: unknown, errors: string[], prefix = 'screenshot'): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  expectEqual(value['stage'], 'reward', `${prefix}.stage`, errors);
  const canvas = requireRecordField(value, 'canvasToDataURL', prefix, errors);
  if (canvas !== null) {
    expectTrue(canvas['ok'], `${prefix}.canvasToDataURL.ok`, errors);
    if (!isPositiveInteger(canvas['bytes'])) errors.push(`${prefix}.canvasToDataURL.bytes must be positive`);
    expectTrue(canvas['pngSignatureOk'], `${prefix}.canvasToDataURL.pngSignatureOk`, errors);
    expectEqual(canvas['width'], 320, `${prefix}.canvasToDataURL.width`, errors);
    expectEqual(canvas['height'], 180, `${prefix}.canvasToDataURL.height`, errors);
    expectEqual(canvas['bitDepth'], 8, `${prefix}.canvasToDataURL.bitDepth`, errors);
    if (canvas['colorType'] !== 2 && canvas['colorType'] !== 6) {
      errors.push(`${prefix}.canvasToDataURL.colorType must be 2 (RGB) or 6 (RGBA)`);
    }
    expectTrue(canvas['decoded'], `${prefix}.canvasToDataURL.decoded`, errors);
    expectTrue(canvas['decodedPixelsMatch'], `${prefix}.canvasToDataURL.decodedPixelsMatch`, errors);
    expectEqual(canvas['mismatchPixels'], 0, `${prefix}.canvasToDataURL.mismatchPixels`, errors);
    expectEqual(canvas['maxChannelDelta'], 0, `${prefix}.canvasToDataURL.maxChannelDelta`, errors);
    if (!isRecord(canvas['comparison'])) errors.push(`${prefix}.canvasToDataURL.comparison must be an object`);
    else expectTrue(canvas['comparison']['passed'], `${prefix}.canvasToDataURL.comparison.passed`, errors);
  }
  const offscreen = requireRecordField(value, 'offscreenPng', prefix, errors);
  if (offscreen !== null) {
    if (!isPositiveInteger(offscreen['bytes'])) errors.push(`${prefix}.offscreenPng.bytes must be positive`);
    expectTrue(offscreen['pngSignatureOk'], `${prefix}.offscreenPng.pngSignatureOk`, errors);
    expectEqual(offscreen['width'], 320, `${prefix}.offscreenPng.width`, errors);
    expectEqual(offscreen['height'], 180, `${prefix}.offscreenPng.height`, errors);
    expectEqual(offscreen['bitDepth'], 8, `${prefix}.offscreenPng.bitDepth`, errors);
    expectEqual(offscreen['colorType'], 6, `${prefix}.offscreenPng.colorType`, errors);
    expectTrue(offscreen['decoded'], `${prefix}.offscreenPng.decoded`, errors);
    expectTrue(offscreen['decodedPixelsMatch'], `${prefix}.offscreenPng.decodedPixelsMatch`, errors);
    expectEqual(offscreen['mismatchPixels'], 0, `${prefix}.offscreenPng.mismatchPixels`, errors);
    expectEqual(offscreen['maxChannelDelta'], 0, `${prefix}.offscreenPng.maxChannelDelta`, errors);
    if (!isRecord(offscreen['comparison'])) errors.push(`${prefix}.offscreenPng.comparison must be an object`);
    else expectTrue(offscreen['comparison']['passed'], `${prefix}.offscreenPng.comparison.passed`, errors);
  }
}

function validateCleanup(value: unknown, errors: string[], prefix = 'cleanup'): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  expectExactStringArray(value['destroyErrors'], [], `${prefix}.destroyErrors`, errors);
  expectEqual(value['destroyedCount'], 14, `${prefix}.destroyedCount`, errors);
  for (const backend of ['webgpu', 'webgl2'] as const) {
    if (!isRecord(value['batchesDisposed']) || value['batchesDisposed'][backend] !== true) {
      errors.push(`${prefix}.batchesDisposed.${backend} must be true`);
    }
    if (!isRecord(value['batchPending']) || value['batchPending'][backend] !== 0) {
      errors.push(`${prefix}.batchPending.${backend} must be 0`);
    }
    if (!isRecord(value['fontAtlasesDisposed']) || value['fontAtlasesDisposed'][backend] !== true) {
      errors.push(`${prefix}.fontAtlasesDisposed.${backend} must be true`);
    }
    if (!isRecord(value['screenTargetsDestroyed']) || value['screenTargetsDestroyed'][backend] !== true) {
      errors.push(`${prefix}.screenTargetsDestroyed.${backend} must be true`);
    }
    const totals = isRecord(value['batchTotals']) ? value['batchTotals'][backend] : null;
    if (!isRecord(totals)) {
      errors.push(`${prefix}.batchTotals.${backend} must be an object`);
    } else {
      expectEqual(totals['pending'], 0, `${prefix}.batchTotals.${backend}.pending`, errors);
      expectTrue(totals['disposed'], `${prefix}.batchTotals.${backend}.disposed`, errors);
      if (!isPositiveInteger(totals['sprites'])) {
        errors.push(`${prefix}.batchTotals.${backend}.sprites must be positive`);
      }
    }
  }
  expectTrue(value['idempotentDispose'], `${prefix}.idempotentDispose`, errors);
  expectExactStringArray(value['glErrorsAfterCleanup'], [], `${prefix}.glErrorsAfterCleanup`, errors);
  expectTrue(value['rawDeviceDestroyed'], `${prefix}.rawDeviceDestroyed`, errors);
  expectTrue(value['canvasUnconfigured'], `${prefix}.canvasUnconfigured`, errors);
}

function validateProfile(value: unknown, errors: string[], prefix = 'profile'): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  expectEqual(value['framesRendered'], 12, `${prefix}.framesRendered`, errors);
  expectEqual(value['scenePassDrawCallsPerStage'], 4, `${prefix}.scenePassDrawCallsPerStage`, errors);
  expectEqual(value['presentPassDrawCallsPerStage'], 1, `${prefix}.presentPassDrawCallsPerStage`, errors);
  if (!isNonNegativeNumber(value['totalStageRenderMs'])) {
    errors.push(`${prefix}.totalStageRenderMs must be non-negative`);
  }
  const stages = value['stages'];
  if (!Array.isArray(stages) || stages.length !== STAGE_NAMES.length) {
    errors.push(`${prefix}.stages must contain ${STAGE_NAMES.length} entries`);
  } else {
    stages.forEach((entry, index) => {
      if (!isRecord(entry) || entry['name'] !== STAGE_NAMES[index]) {
        errors.push(`${prefix}.stages[${index}].name must be ${JSON.stringify(STAGE_NAMES[index])}`);
      } else if (!isNonNegativeNumber(entry['renderedAtMs'])) {
        errors.push(`${prefix}.stages[${index}].renderedAtMs must be non-negative`);
      }
    });
  }
  const spritesPerStage = value['spritesPerStage'];
  if (!Array.isArray(spritesPerStage) || spritesPerStage.length !== STAGE_NAMES.length) {
    errors.push(`${prefix}.spritesPerStage must contain ${STAGE_NAMES.length} entries`);
  } else {
    spritesPerStage.forEach((entry, index) => {
      if (!isRecord(entry)) {
        errors.push(`${prefix}.spritesPerStage[${index}] must be an object`);
        return;
      }
      expectEqual(entry['name'], STAGE_NAMES[index], `${prefix}.spritesPerStage[${index}].name`, errors);
      if (!isPositiveInteger(entry['sprites'])) errors.push(`${prefix}.spritesPerStage[${index}].sprites must be positive`);
      expectEqual(entry['batches'], 4, `${prefix}.spritesPerStage[${index}].batches`, errors);
      expectEqual(entry['drawCalls'], 4, `${prefix}.spritesPerStage[${index}].drawCalls`, errors);
    });
  }
  if (typeof value['note'] !== 'string' || !value['note'].includes('NOT a device performance baseline')) {
    errors.push(`${prefix}.note must state that JS timing is NOT a device performance baseline`);
  }
}

function validatePageDiagnostics(value: unknown, errors: string[], prefix = 'diagnostics'): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  expectExactStringArray(value['uncapturedErrors'], [], `${prefix}.uncapturedErrors`, errors);
  expectExactStringArray(value['glErrors'], [], `${prefix}.glErrors`, errors);
  expectExactStringArray(value['runtimeErrors'], [], `${prefix}.runtimeErrors`, errors);
  if (value['deviceLostBeforeCleanup'] !== null) errors.push(`${prefix}.deviceLostBeforeCleanup must be null`);
  if (value['deviceLostBeforeRawDestroy'] !== null) errors.push(`${prefix}.deviceLostBeforeRawDestroy must be null`);
  const scope = requireRecordField(value, 'errorScope', prefix, errors);
  if (scope !== null) {
    expectTrue(scope['pushed'], `${prefix}.errorScope.pushed`, errors);
    expectTrue(scope['popped'], `${prefix}.errorScope.popped`, errors);
    if (scope['error'] !== null) errors.push(`${prefix}.errorScope.error must be null`);
    if (scope['popError'] !== null) errors.push(`${prefix}.errorScope.popError must be null`);
  }
  if (!isRecord(value['cleanup'])) errors.push(`${prefix}.cleanup must be an object`);
}

function validateAtlasAndShaderArrays(
  value: Record<string, unknown>,
  errors: string[],
  prefix: string,
): void {
  const shader = requireRecordField(value, 'shader', prefix, errors);
  if (shader !== null) {
    const wgsl = requireRecordField(shader, 'wgsl', `${prefix}.shader`, errors);
    if (wgsl !== null) {
      if (!isPositiveInteger(wgsl['bytes'])) errors.push(`${prefix}.shader.wgsl.bytes must be positive`);
      if (!isPositiveInteger(wgsl['charLength'])) errors.push(`${prefix}.shader.wgsl.charLength must be positive`);
      if (!isNonEmptyString(wgsl['hash'])) errors.push(`${prefix}.shader.wgsl.hash must be non-empty`);
      expectTrue(wgsl['sharedVertexFragmentSource'], `${prefix}.shader.wgsl.sharedVertexFragmentSource`, errors);
      expectEqual(
        isRecord(wgsl['vertexBindings']) ? wgsl['vertexBindings']['uniformBlocks'] : undefined,
        1,
        `${prefix}.shader.wgsl.vertexBindings.uniformBlocks`,
        errors,
      );
      expectEqual(
        isRecord(wgsl['fragmentBindings']) ? wgsl['fragmentBindings']['textures'] : undefined,
        1,
        `${prefix}.shader.wgsl.fragmentBindings.textures`,
        errors,
      );
      if (!Array.isArray(wgsl['entryPoints']) || wgsl['entryPoints'].length !== 2) {
        errors.push(`${prefix}.shader.wgsl.entryPoints must contain vertex + fragment entry points`);
      }
    }
    const glsl = requireRecordField(shader, 'glsl', `${prefix}.shader`, errors);
    if (glsl !== null) {
      expectEqual(glsl['language'], 'glsl-es-300', `${prefix}.shader.glsl.language`, errors);
      if (!isPositiveInteger(glsl['vertexBytes'])) errors.push(`${prefix}.shader.glsl.vertexBytes must be positive`);
      if (!isPositiveInteger(glsl['fragmentBytes'])) errors.push(`${prefix}.shader.glsl.fragmentBytes must be positive`);
      if (!isNonEmptyString(glsl['vertexEntryPoint'])) errors.push(`${prefix}.shader.glsl.vertexEntryPoint must be non-empty`);
      if (!isNonEmptyString(glsl['fragmentEntryPoint'])) errors.push(`${prefix}.shader.glsl.fragmentEntryPoint must be non-empty`);
      expectEqual(isRecord(glsl['vertexBindings']) ? glsl['vertexBindings']['uniformBlocks'] : undefined, 1, `${prefix}.shader.glsl.vertexBindings.uniformBlocks`, errors);
      expectEqual(isRecord(glsl['fragmentBindings']) ? glsl['fragmentBindings']['textures'] : undefined, 1, `${prefix}.shader.glsl.fragmentBindings.textures`, errors);
      if (!isPositiveInteger(glsl['metaBytes'])) errors.push(`${prefix}.shader.glsl.metaBytes must be positive`);
      if (!Array.isArray(glsl['files']) || glsl['files'].length !== 2) {
        errors.push(`${prefix}.shader.glsl.files must list the vertex + fragment GLSL files`);
      }
    }
  }
  const atlases = requireRecordField(value, 'atlases', prefix, errors);
  if (atlases !== null) {
    const tile = atlases['tileAtlas'];
    if (!isRecord(tile)) errors.push(`${prefix}.atlases.tileAtlas must be an object`);
    else {
      expectEqual(tile['width'], 96, `${prefix}.atlases.tileAtlas.width`, errors);
      expectEqual(tile['height'], 32, `${prefix}.atlases.tileAtlas.height`, errors);
      if (!Array.isArray(tile['tiles']) || tile['tiles'].length !== 5) {
        errors.push(`${prefix}.atlases.tileAtlas.tiles must list 5 tiles`);
      }
      if (!isHexHash(tile['topDownHash'])) errors.push(`${prefix}.atlases.tileAtlas.topDownHash must be a hash`);
      expectEqual(tile['uploadBytes'], 96 * 32 * 4, `${prefix}.atlases.tileAtlas.uploadBytes`, errors);
    }
    const chars = atlases['characterAtlas'];
    if (!isRecord(chars)) errors.push(`${prefix}.atlases.characterAtlas must be an object`);
    else {
      expectEqual(chars['width'], 120, `${prefix}.atlases.characterAtlas.width`, errors);
      expectEqual(chars['height'], 96, `${prefix}.atlases.characterAtlas.height`, errors);
      expectEqual(chars['frameWidth'], 20, `${prefix}.atlases.characterAtlas.frameWidth`, errors);
      expectEqual(chars['frameHeight'], 24, `${prefix}.atlases.characterAtlas.frameHeight`, errors);
      expectEqual(chars['frames'], 6, `${prefix}.atlases.characterAtlas.frames`, errors);
      expectEqual(chars['uploadBytes'], 120 * 96 * 4, `${prefix}.atlases.characterAtlas.uploadBytes`, errors);
      if (!isRecord(chars['opaquePixels'])) errors.push(`${prefix}.atlases.characterAtlas.opaquePixels must be an object`);
      else {
        for (const char of ['hero', 'elder', 'bandit', 'herbalist']) {
          if (!isPositiveInteger(chars['opaquePixels'][char])) {
            errors.push(`${prefix}.atlases.characterAtlas.opaquePixels.${char} must be positive`);
          }
        }
      }
    }
    const font = atlases['fontAtlas'];
    if (!isRecord(font)) errors.push(`${prefix}.atlases.fontAtlas must be an object`);
    else {
      expectEqual(font['characters'], 95, `${prefix}.atlases.fontAtlas.characters`, errors);
      expectEqual(font['width'], 253, `${prefix}.atlases.fontAtlas.width`, errors);
      expectEqual(font['height'], 25, `${prefix}.atlases.fontAtlas.height`, errors);
      expectEqual(font['padding'], 1, `${prefix}.atlases.fontAtlas.padding`, errors);
      expectEqual(font['dataBytes'], 253 * 25 * 4, `${prefix}.atlases.fontAtlas.dataBytes`, errors);
      if (!isHexHash(font['dataHash'])) errors.push(`${prefix}.atlases.fontAtlas.dataHash must be a hash`);
    }
  }
  const tiles = requireRecordField(value, 'tiles', prefix, errors);
  if (tiles !== null) {
    expectEqual(tiles['projectionMatches'], 48, `${prefix}.tiles.projectionMatches`, errors);
    expectEqual(tiles['projectionMismatches'], 0, `${prefix}.tiles.projectionMismatches`, errors);
    const stats = tiles['stats'];
    if (!isRecord(stats)) errors.push(`${prefix}.tiles.stats must be an object`);
    else {
      expectEqual(stats['totalTiles'], 51, `${prefix}.tiles.stats.totalTiles`, errors);
      expectEqual(stats['emittedTiles'], 51, `${prefix}.tiles.stats.emittedTiles`, errors);
      expectEqual(stats['culledTiles'], 0, `${prefix}.tiles.stats.culledTiles`, errors);
      expectEqual(stats['emptyTiles'], 45, `${prefix}.tiles.stats.emptyTiles`, errors);
      expectEqual(stats['layers'], 2, `${prefix}.tiles.stats.layers`, errors);
    }
    if (!Array.isArray(tiles['landmarks']) || tiles['landmarks'].length !== 7) {
      errors.push(`${prefix}.tiles.landmarks must list 7 tile landmarks`);
    }
  }
  for (const key of ['adapter', 'webgl2', 'devices', 'canvas'] as const) {
    if (!isRecord(value[key])) errors.push(`${prefix}.${key} must be an object`);
  }
  const adapter = isRecord(value['adapter']) ? value['adapter'] : null;
  if (adapter !== null) {
    expectTrue(adapter['available'], `${prefix}.adapter.available`, errors);
    if (!isNonEmptyString(adapter['preferredCanvasFormat'])) {
      errors.push(`${prefix}.adapter.preferredCanvasFormat must be non-empty`);
    }
    const canvas = adapter['canvas'];
    if (
      !isRecord(canvas) ||
      canvas['width'] !== 320 ||
      canvas['height'] !== 180 ||
      canvas['context'] !== 'webgpu' ||
      canvas['format'] !== 'rgba8unorm' ||
      canvas['alphaMode'] !== 'opaque'
    ) {
      errors.push(`${prefix}.adapter.canvas must be 320x180 webgpu rgba8unorm opaque`);
    }
    expectExactStringArray(
      isRecord(canvas) ? canvas['usageFlags'] : null,
      ['RENDER_ATTACHMENT', 'COPY_SRC'],
      `${prefix}.adapter.canvas.usageFlags`,
      errors,
    );
    if (!Array.isArray(adapter['features'])) errors.push(`${prefix}.adapter.features must be an array`);
    if (!isRecord(adapter['limits'])) errors.push(`${prefix}.adapter.limits must be an object`);
  }
  const webgl2 = isRecord(value['webgl2']) ? value['webgl2'] : null;
  if (webgl2 !== null) {
    expectTrue(webgl2['available'], `${prefix}.webgl2.available`, errors);
    if (!isNonEmptyString(webgl2['renderer'])) errors.push(`${prefix}.webgl2.renderer must be non-empty`);
    if (!isNonEmptyString(webgl2['version'])) errors.push(`${prefix}.webgl2.version must be non-empty`);
    expectEqual(webgl2['contextLost'], false, `${prefix}.webgl2.contextLost`, errors);
    const device = webgl2['device'];
    if (!isRecord(device) || device['backend'] !== 'webgl2') {
      errors.push(`${prefix}.webgl2.device.backend must be "webgl2"`);
    }
  }
  const devices = isRecord(value['devices']) ? value['devices'] : null;
  if (devices !== null) {
    for (const backend of ['webgpu', 'webgl2'] as const) {
      const device = devices[backend];
      if (!isRecord(device) || device['backend'] !== backend) {
        errors.push(`${prefix}.devices.${backend}.backend must be ${JSON.stringify(backend)}`);
      } else if (!isRecord(device['caps'])) {
        errors.push(`${prefix}.devices.${backend}.caps must be an object`);
      }
    }
  }
  const canvas = isRecord(value['canvas']) ? value['canvas'] : null;
  if (canvas !== null) {
    expectEqual(canvas['width'], 320, `${prefix}.canvas.width`, errors);
    expectEqual(canvas['height'], 180, `${prefix}.canvas.height`, errors);
  }
}

function validateWalkAndDialogueExtras(value: Record<string, unknown>, errors: string[]): void {
  const walk = value['walkToElder'];
  if (!isRecord(walk)) errors.push('walkToElder must be an object');
  else {
    expectEqual(walk['totalTicks'], 12, 'walkToElder.totalTicks', errors);
    expectEqual(walk['stageTick'], 5, 'walkToElder.stageTick', errors);
    expectEqual(walk['tickMs'], 80, 'walkToElder.tickMs', errors);
    expectTrue(walk['finalMatchesMove'], 'walkToElder.finalMatchesMove', errors);
    const move = walk['moveResult'];
    if (!isRecord(move)) errors.push('walkToElder.moveResult must be an object');
    else {
      expectEqual(move['steps'], 6, 'walkToElder.moveResult.steps', errors);
      expectTrue(move['arrived'], 'walkToElder.moveResult.arrived', errors);
      const finalPosition = move['finalPosition'];
      if (!isRecord(finalPosition) || finalPosition['x'] !== 4 || finalPosition['y'] !== 2) {
        errors.push('walkToElder.moveResult.finalPosition must be { x: 4, y: 2 }');
      }
    }
    const frames = walk['framesVisited'];
    if (!Array.isArray(frames) || frames.length !== 4) {
      errors.push('walkToElder.framesVisited must list 4 walk frames');
    }
    if (!isPositiveInteger(walk['changedFrames'])) errors.push('walkToElder.changedFrames must be positive');
    if (!Array.isArray(walk['ticks']) || walk['ticks'].length !== 12) {
      errors.push('walkToElder.ticks must contain 12 entries');
    }
  }
  const dialogue = value['dialogue'];
  if (!isRecord(dialogue)) errors.push('dialogue must be an object');
  else {
    expectExactStringArray(dialogue['nodesVisited'], ['start', 'offer', 'accept'], 'dialogue.nodesVisited', errors);
    expectTrue(dialogue['finished'], 'dialogue.finished', errors);
    expectTrue(dialogue['questAccepted'], 'dialogue.questAccepted', errors);
    const chosen = dialogue['chosen'];
    if (!isRecord(chosen) || chosen['nodeId'] !== 'offer' || chosen['choiceId'] !== 'accept') {
      errors.push('dialogue.chosen must be the offer node Accept choice');
    }
    const panel = dialogue['dialoguePanel'];
    if (
      !isRecord(panel) ||
      panel['mainLines'] !== 2 ||
      panel['choicesLines'] !== 1 ||
      panel['mainGlyphs'] !== 47 ||
      panel['choicesGlyphs'] !== 17
    ) {
      errors.push('dialogue.dialoguePanel must be { mainLines: 2, choicesLines: 1, mainGlyphs: 47, choicesGlyphs: 17 }');
    }
  }
}

// ── Page result validation ──────────────────────────────────────────────────

export function validateRpgDemoPageResult(value: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { valid: false, errors: ['page result must be an object'] };
  }
  validateChecks(value['checks'], false, errors);
  if (typeof value['ok'] !== 'boolean') {
    errors.push('ok must be boolean');
    return { valid: false, errors };
  }
  if (value['ok'] !== true) {
    if (!isNonEmptyString(value['error'])) errors.push('error must be a non-empty string when ok is false');
    return { valid: errors.length === 0, errors };
  }
  if (value['error'] !== undefined && value['error'] !== null) {
    errors.push('error must be absent when ok is true');
  }
  validateChecks(value['checks'], true, errors);
  validateStageList(value['stages'], errors);
  validateStageDifferences(value['stageDifferences'], errors);
  validateAnimation(value['animation'], errors);
  validateTypewriter(value['typewriter'], errors);
  validateRpg(value['rpg'], errors);
  validateScreenshot(value['screenshot'], errors);
  validateCleanup(value['cleanup'], errors);
  validateProfile(value['profile'], errors);
  validatePageDiagnostics(value['diagnostics'], errors);
  validateAtlasAndShaderArrays(value, errors, 'page');
  validateWalkAndDialogueExtras(value, errors);
  const assetUploads = value['assetUploads'];
  if (!isRecord(assetUploads)) errors.push('assetUploads must be an object');
  else {
    expectEqual(assetUploads['tileUploadBytes'], 96 * 32 * 4, 'assetUploads.tileUploadBytes', errors);
    expectEqual(assetUploads['charUploadBytes'], 120 * 96 * 4, 'assetUploads.charUploadBytes', errors);
    if (!isHexHash(assetUploads['fontDataHash'])) errors.push('assetUploads.fontDataHash must be a hash');
  }
  return { valid: errors.length === 0, errors };
}

// ── Top-level driver report validation ──────────────────────────────────────

export function validateRpgDemoReport(value: unknown, exitCode?: number): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { valid: false, errors: ['report must be an object'] };
  }
  if (value['spike'] !== 'rpg-demo') errors.push('spike must be "rpg-demo"');
  if (value['evidenceLevel'] !== EVIDENCE_LEVEL) {
    errors.push(`evidenceLevel must be ${JSON.stringify(EVIDENCE_LEVEL)}`);
  }
  if (typeof value['ok'] !== 'boolean') {
    errors.push('ok must be boolean');
    return { valid: false, errors };
  }
  if (typeof value['exitCode'] !== 'number' || !Number.isSafeInteger(value['exitCode'])) {
    errors.push('exitCode must be an integer');
  } else {
    if (exitCode !== undefined && value['exitCode'] !== exitCode) {
      errors.push(`exitCode (${value['exitCode']}) must equal the process exit code (${exitCode})`);
    }
    if (value['ok'] === true && value['exitCode'] !== 0) errors.push('exitCode must be 0 when ok is true');
    if (value['ok'] === false && value['exitCode'] === 0) errors.push('exitCode must be non-zero when ok is false');
  }
  if (value['ok'] !== true) {
    if (!isNonEmptyString(value['error'])) errors.push('error must be a non-empty string when ok is false');
    return { valid: errors.length === 0, errors };
  }
  if (value['error'] !== undefined) errors.push('error must be absent when ok is true');
  if (value['page'] !== undefined) errors.push('top-level page must not duplicate the page result');

  const runtime = requireRecordField(value, 'runtime', '', errors);
  if (runtime !== null) {
    for (const key of ['bun', 'platform', 'arch', 'chromeVersion'] as const) {
      if (!isNonEmptyString(runtime[key])) errors.push(`runtime.${key} must be a non-empty string`);
    }
  }
  const browser = requireRecordField(value, 'browser', '', errors);
  if (browser !== null) {
    if (!isNonEmptyString(browser['path'])) errors.push('browser.path must be a non-empty string');
    if (!isNonEmptyString(browser['version'])) errors.push('browser.version must be a non-empty string');
  }
  const chromeFlags = value['chromeFlags'];
  if (!Array.isArray(chromeFlags) || chromeFlags.length === 0) {
    errors.push('chromeFlags must be a non-empty array');
  } else {
    if (!chromeFlags.includes('--enable-unsafe-webgpu')) {
      errors.push('chromeFlags must include --enable-unsafe-webgpu');
    }
    if (chromeFlags.some((flag) => typeof flag === 'string' && flag.startsWith('--disable-gpu'))) {
      errors.push('chromeFlags must not disable the GPU');
    }
  }
  if (typeof value['headless'] !== 'boolean') errors.push('headless must be boolean');
  if (typeof value['pageUrl'] !== 'string' || !value['pageUrl'].startsWith('http://127.0.0.1:')) {
    errors.push('pageUrl must be an http://127.0.0.1:<port>/ URL');
  }
  const shaderArtifacts = requireRecordField(value, 'shaderArtifacts', '', errors);
  if (shaderArtifacts !== null) {
    if (!isNonEmptyString(shaderArtifacts['dir'])) errors.push('shaderArtifacts.dir must be non-empty');
    expectTrue(shaderArtifacts['allPresent'], 'shaderArtifacts.allPresent', errors);
    const files = shaderArtifacts['files'];
    if (!Array.isArray(files) || files.length !== 4) {
      errors.push('shaderArtifacts.files must list 4 files (3 generated + WGSL)');
    } else {
      for (const file of files) {
        if (!isRecord(file) || !isNonEmptyString(file['name']) || file['present'] !== true || !isPositiveInteger(file['bytes'])) {
          errors.push('shaderArtifacts.files entries must have name/present=true/positive bytes');
          break;
        }
      }
    }
    const wgsl = shaderArtifacts['wgsl'];
    if (!isRecord(wgsl) || !isPositiveInteger(wgsl['bytes']) || !isNonEmptyString(wgsl['hash'])) {
      errors.push('shaderArtifacts.wgsl must have positive bytes + hash');
    }
  }
  if (!isPositiveInteger(value['bundleBytes'])) errors.push('bundleBytes must be a positive integer');
  if (!isNonNegativeNumber(value['durationMs'])) errors.push('durationMs must be non-negative');
  validateStageList(value['stages'], errors);
  validateStageDifferences(value['stageDifferences'], errors);
  validateAnimation(value['animation'], errors);
  validateTypewriter(value['typewriter'], errors);
  validateRpg(value['rpg'], errors);
  validateScreenshot(value['screenshot'], errors);
  validateCleanup(value['cleanup'], errors);
  validateProfile(value['profile'], errors);
  validateAtlasAndShaderArrays(value, errors, 'page');
  validateWalkAndDialogueExtras(value, errors);
  validateChecks(value['checks'], true, errors);

  const summary = requireRecordField(value, 'summary', '', errors);
  if (summary !== null) {
    expectEqual(summary['stagesTotal'], STAGE_NAMES.length, 'summary.stagesTotal', errors);
    expectEqual(summary['stagesPassed'], STAGE_NAMES.length, 'summary.stagesPassed', errors);
    if (Array.isArray(value['checks'])) {
      expectEqual(summary['checksTotal'], value['checks'].length, 'summary.checksTotal', errors);
      expectEqual(summary['checksPassed'], value['checks'].length, 'summary.checksPassed', errors);
      if (!isPositiveInteger(summary['checksTotal']) || (summary['checksTotal'] as number) < REQUIRED_CHECK_IDS.length) {
        errors.push(`summary.checksTotal must be >= ${REQUIRED_CHECK_IDS.length}`);
      }
    }
    expectEqual(summary['uniqueStageHashesWebgpu'], STAGE_NAMES.length, 'summary.uniqueStageHashesWebgpu', errors);
    expectEqual(summary['uniqueStageHashesWebgl2'], STAGE_NAMES.length, 'summary.uniqueStageHashesWebgl2', errors);
    if (isRecord(value['stageDifferences'])) {
      expectEqual(
        summary['minStageDiffMismatchPixels'],
        value['stageDifferences']['minMismatchPixels'],
        'summary.minStageDiffMismatchPixels',
        errors,
      );
      expectEqual(
        summary['minStageDiffMaxChannelDelta'],
        value['stageDifferences']['minMaxChannelDelta'],
        'summary.minStageDiffMaxChannelDelta',
        errors,
      );
      const thresholds = isRecord(value['stageDifferences']['thresholds'])
        ? value['stageDifferences']['thresholds']
        : null;
      expectEqual(
        summary['stageDiffThresholdMismatchPixels'],
        thresholds?.['minMismatchPixels'] ?? null,
        'summary.stageDiffThresholdMismatchPixels',
        errors,
      );
    }
    expectTrue(summary['allStagePairsDiffer'], 'summary.allStagePairsDiffer', errors);
    expectTrue(summary['animationOk'], 'summary.animationOk', errors);
    expectTrue(summary['typewriterOk'], 'summary.typewriterOk', errors);
    expectTrue(summary['rpgOk'], 'summary.rpgOk', errors);
    expectTrue(summary['screenshotOk'], 'summary.screenshotOk', errors);
    expectTrue(summary['cleanupOk'], 'summary.cleanupOk', errors);
    expectTrue(summary['diagnosticsEmpty'], 'summary.diagnosticsEmpty', errors);
    expectTrue(summary['wgslAssetHashMatch'], 'summary.wgslAssetHashMatch', errors);
    expectEqual(summary['evidenceLevel'], EVIDENCE_LEVEL, 'summary.evidenceLevel', errors);
  }

  const diagnostics = value['diagnostics'];
  if (!Array.isArray(diagnostics)) errors.push('diagnostics must be an array');
  else if (diagnostics.length !== 0) errors.push('diagnostics must be empty when ok is true');

  const pageDiagnostics = requireRecordField(value, 'pageDiagnostics', '', errors);
  if (pageDiagnostics !== null) {
    if (!Array.isArray(pageDiagnostics['consoleLines'])) errors.push('pageDiagnostics.consoleLines must be an array');
    const exceptions = pageDiagnostics['exceptions'];
    if (!Array.isArray(exceptions)) errors.push('pageDiagnostics.exceptions must be an array');
    else if (exceptions.length !== 0) errors.push('pageDiagnostics.exceptions must be empty');
    expectTrue(pageDiagnostics['wgslAssetHashMatch'], 'pageDiagnostics.wgslAssetHashMatch', errors);
    const page = pageDiagnostics['page'];
    if (!isRecord(page)) errors.push('pageDiagnostics.page must be an object');
    else {
      expectExactStringArray(page['uncapturedErrors'], [], 'pageDiagnostics.page.uncapturedErrors', errors);
      expectExactStringArray(page['glErrors'], [], 'pageDiagnostics.page.glErrors', errors);
      expectExactStringArray(page['runtimeErrors'], [], 'pageDiagnostics.page.runtimeErrors', errors);
      if (page['deviceLostBeforeCleanup'] !== null) {
        errors.push('pageDiagnostics.page.deviceLostBeforeCleanup must be null');
      }
      const scope = page['errorScope'];
      if (!isRecord(scope) || scope['error'] !== null || scope['popError'] !== null) {
        errors.push('pageDiagnostics.page.errorScope must be clean');
      }
    }
  }
  if (value['tempDir'] !== undefined) {
    if (typeof value['tempDir'] !== 'string' || !value['tempDir'].includes('vento-rpg-demo-')) {
      errors.push('tempDir must be a vento-rpg-demo-* temp directory');
    }
  }
  return { valid: errors.length === 0, errors };
}

// ── Self-test fixture ───────────────────────────────────────────────────────

const HERO_IDLE_UV = { u0: 0.6666666666666666, v0: 0, u1: 0.8333333333333334, v1: 0.3 };
const STAGE_STATE_FIXTURES: Record<string, Record<string, unknown>> = {
  world: {
    hero: { id: 'hero', anim: { clip: 'idle', frameIndex: 0, elapsedMs: 0, completedLoops: 0, playing: true, uvRect: HERO_IDLE_UV }, usedToSprite: true, grid: { x: 0, y: 0 }, world: { x: 144, y: 40 }, footY: 42, uvRect: HERO_IDLE_UV },
    characters: { hero: {}, elder: {}, bandit: {}, herbalist: {} },
    hud: { line1: 'HP 60/60  MP 24/24  Gold 10  Lv 1  EXP 0', line2: 'Quest: none', questStatus: 'inactive' },
  },
  walk: {
    hero: { id: 'hero', anim: { clip: 'walk', frameIndex: 3, elapsedMs: 40, completedLoops: 0, playing: true, uvRect: HERO_IDLE_UV }, usedToSprite: true, grid: { x: 2.5, y: 0 }, world: { x: 184, y: 60 }, footY: 62, uvRect: HERO_IDLE_UV },
    characters: { hero: {}, elder: {}, bandit: {}, herbalist: {} },
    hud: { line1: 'HP 60/60  MP 24/24  Gold 10  Lv 1  EXP 0', line2: 'Quest: none  Walk 3/6', questStatus: 'inactive' },
    walk: { tick: 5, totalTicks: 12, tickMs: 80, step: 3, totalSteps: 6, advanceMs: 400, grid: { x: 2.5, y: 0 }, world: { x: 184, y: 60 } },
  },
  'dialogue-partial': {
    hero: { id: 'hero', anim: { clip: 'idle', frameIndex: 1, elapsedMs: 420, completedLoops: 0, playing: true, uvRect: HERO_IDLE_UV }, usedToSprite: true, grid: { x: 4, y: 2 }, world: { x: 176, y: 88 }, footY: 90, uvRect: HERO_IDLE_UV },
    characters: { hero: {}, elder: {}, bandit: {}, herbalist: {} },
    hud: { line1: 'HP 60/60  MP 24/24  Gold 10  Lv 1  EXP 0', line2: 'Quest: none', questStatus: 'inactive' },
    typewriter: { visibleChars: 21, totalChars: 70, visibleText: 'Elder: Bandits stole ', isComplete: false, progress: 0.3 },
    rpgDialogue: { active: true, nodeId: 'start', speaker: 'Elder', visibleChars: 21, textComplete: false, awaitingChoice: false },
    dialoguePanel: { mainLines: 1, choicesLines: 0 },
  },
  'dialogue-full': {
    hero: { id: 'hero', anim: { clip: 'idle', frameIndex: 1, elapsedMs: 420, completedLoops: 2, playing: true, uvRect: HERO_IDLE_UV }, usedToSprite: true, grid: { x: 4, y: 2 }, world: { x: 176, y: 88 }, footY: 90, uvRect: HERO_IDLE_UV },
    characters: { hero: {}, elder: {}, bandit: {}, herbalist: {} },
    hud: { line1: 'HP 60/60  MP 24/24  Gold 10  Lv 1  EXP 0', line2: 'Quest: none', questStatus: 'inactive' },
    typewriter: { visibleChars: 57, totalChars: 57, visibleText: 'Elder: Will you clear the east road and bring back peace?', isComplete: true, progress: 1 },
    rpgDialogue: {
      active: true,
      nodeId: 'offer',
      speaker: 'Elder',
      visibleChars: 57,
      textComplete: true,
      awaitingChoice: true,
      choices: [
        { index: 0, text: 'Accept', enabled: true },
        { index: 1, text: 'Decline', enabled: true },
      ],
    },
    dialoguePanel: { mainLines: 2, choicesLines: 1, mainGlyphs: 47, choicesGlyphs: 17 },
  },
  combat: {
    hero: { id: 'hero', anim: { clip: 'idle', frameIndex: 0, elapsedMs: 0, completedLoops: 0, playing: true, uvRect: HERO_IDLE_UV }, usedToSprite: true, grid: { x: 4, y: 4 }, world: { x: 144, y: 104 }, footY: 106, uvRect: HERO_IDLE_UV },
    characters: { hero: {}, elder: {}, bandit: {}, herbalist: {} },
    hud: { line1: 'HP 46/60  MP 21/24  Gold 10  Lv 1  EXP 0', line2: 'Quest: Bandit Trouble  Defeat 0/1  Ask 0/1', questStatus: 'active' },
    combat: {
      round: 5,
      currentActorId: 'hero',
      status: 'active',
      bandit: { id: 'bandit-camp', name: 'Bandit', hp: 14, maxHp: 34, mp: 0 },
      hero: { hp: 46, mp: 21, maxHp: 60, maxMp: 24 },
      logLine: 'Bandit used Fierce Chop! -7 HP',
      actionsApplied: 8,
    },
  },
  reward: {
    hero: { id: 'hero', anim: { clip: 'idle', frameIndex: 0, elapsedMs: 300, completedLoops: 0, playing: true, uvRect: HERO_IDLE_UV }, usedToSprite: true, grid: { x: 4, y: 4 }, world: { x: 144, y: 104 }, footY: 106, uvRect: HERO_IDLE_UV },
    characters: { hero: {}, elder: {}, bandit: {}, herbalist: {} },
    hud: { line1: 'HP 42/60  MP 21/24  Gold 40  Lv 1  EXP 50', line2: 'Quest: Bandit Trouble  Defeat 1/1  Ask 0/1', questStatus: 'active' },
    combatResult: {
      status: 'victory',
      rewards: { exp: 50, gold: 30, items: [{ itemId: 'iron-sword', quantity: 1 }, { itemId: 'healing-salve', quantity: 2 }] },
      playerHp: 42,
      playerMp: 21,
    },
    rewardPanel: {
      victoryLine: 'Victory! +50 EXP +30 Gold',
      questLine: 'Quest: Bandit Trouble  Defeat 1/1',
      itemsLine: 'Got Iron Sword x1, Healing Salve x2',
    },
  },
};

const STAGE_EXTRA_FIXTURES: Record<string, Record<string, unknown>> = {
  world: {
    tileLandmarks: {
      webgpu: {
        passed: true,
        mismatches: 0,
        samples: {
          'water.top-wave': { expected: [96, 176, 240, 255], actual: [96, 176, 240, 255], matches: true },
          'water.bottom-deep': { expected: [20, 56, 116, 255], actual: [20, 56, 116, 255], matches: true },
          'building.roof': { expected: [188, 72, 64, 255], actual: [188, 72, 64, 255], matches: true },
          'building.wall': { expected: [224, 204, 160, 255], actual: [224, 204, 160, 255], matches: true },
          'building.door': { expected: [88, 56, 32, 255], actual: [88, 56, 32, 255], matches: true },
          'tree.canopy': { expected: [52, 128, 64, 255], actual: [52, 128, 64, 255], matches: true },
          'tree.trunk': { expected: [96, 64, 36, 255], actual: [96, 64, 36, 255], matches: true },
        },
      },
      webgl2: {
        passed: true,
        mismatches: 0,
        samples: {
          'water.top-wave': { expected: [96, 176, 240, 255], actual: [96, 176, 240, 255], matches: true },
          'water.bottom-deep': { expected: [20, 56, 116, 255], actual: [20, 56, 116, 255], matches: true },
          'building.roof': { expected: [188, 72, 64, 255], actual: [188, 72, 64, 255], matches: true },
          'building.wall': { expected: [224, 204, 160, 255], actual: [224, 204, 160, 255], matches: true },
          'building.door': { expected: [88, 56, 32, 255], actual: [88, 56, 32, 255], matches: true },
          'tree.canopy': { expected: [52, 128, 64, 255], actual: [52, 128, 64, 255], matches: true },
          'tree.trunk': { expected: [96, 64, 36, 255], actual: [96, 64, 36, 255], matches: true },
        },
      },
    },
  },
  'dialogue-partial': {
    textOrientation: {
      webgpu: { passed: true, glyphsChecked: 18, pixelsChecked: 18 * 35, onPixels: 300, offPixels: 330, mismatches: 0, flippedMismatches: 90, panelBackground: [4, 6, 10, 255] },
      webgl2: { passed: true, glyphsChecked: 18, pixelsChecked: 18 * 35, onPixels: 300, offPixels: 330, mismatches: 0, flippedMismatches: 90, panelBackground: [4, 6, 10, 255] },
    },
  },
  'dialogue-full': {
    textOrientation: {
      webgpu: { passed: true, glyphsChecked: 47, pixelsChecked: 47 * 35, onPixels: 700, offPixels: 945, mismatches: 0, flippedMismatches: 250, panelBackground: [4, 6, 10, 255] },
      webgl2: { passed: true, glyphsChecked: 47, pixelsChecked: 47 * 35, onPixels: 700, offPixels: 945, mismatches: 0, flippedMismatches: 250, panelBackground: [4, 6, 10, 255] },
    },
  },
};

const STAGE_UI_SPRITES: Record<string, number> = {
  world: 2,
  walk: 2,
  'dialogue-partial': 7,
  'dialogue-full': 7,
  combat: 11,
  reward: 7,
};
const STAGE_GLYPHS: Record<string, number> = {
  world: 55,
  walk: 61,
  'dialogue-partial': 80,
  'dialogue-full': 143,
  combat: 138,
  reward: 152,
};

function hashFor(index: number): string {
  return (0xabc0000000000000n + BigInt(index + 1) * 0x1111111n).toString(16).padStart(16, '0');
}

function buildStageFixture(index: number): Record<string, unknown> {
  const name = STAGE_NAMES[index]!;
  const characters = name === 'reward' ? 3 : 4;
  const glyphs = STAGE_GLYPHS[name]!;
  const uiSprites = STAGE_UI_SPRITES[name]!;
  const sprites = 51 + characters + uiSprites + glyphs;
  const hash = hashFor(index);
  const sceneStats = { sprites, batches: 4, drawCalls: 4, vertices: sprites * 4, indices: sprites * 6 };
  const presentStats = { sprites: 1, batches: 1, drawCalls: 1, vertices: 4, indices: 6 };
  const tileStats = { totalTiles: 51, emittedTiles: 51, culledTiles: 0, emptyTiles: 45, layers: 2 };
  const graph = { executed: ['rpg-scene', 'rpg-present'], skipped: [], degradations: [] };
  const backend = (): Record<string, unknown> => ({
    hash,
    width: 320,
    height: 180,
    bytes: 320 * 180 * 4,
    sceneStats: { ...sceneStats },
    presentStats: { ...presentStats },
    tileStats: { ...tileStats },
    graph: { ...graph, executed: [...graph.executed] },
    glyphs,
    uiSprites,
    characters,
  });
  const comparison = {
    passed: true,
    width: 320,
    height: 180,
    expectedWidth: 320,
    expectedHeight: 180,
    dimensionsMatch: true,
    totalPixels: 320 * 180,
    mismatchPixels: 0,
    mismatchRatio: 0,
    maxChannelDelta: 0,
    tolerance: 0,
    actualHash: hash,
    expectedHash: hash,
    hashesMatch: true,
  };
  return {
    name,
    description: `fixture stage ${name}`,
    advanceMs: index * 400,
    renderedAtMs: 1.5,
    webgpu: backend(),
    webgl2: backend(),
    comparison: { ...comparison },
    presentComparison: { ...comparison },
    expected: {
      sprites,
      glyphs,
      uiSprites,
      characters,
      tileSprites: 51,
    },
    statsValid: true,
    graphValid: true,
    tileStatsValid: true,
    layoutMetrics: {},
    state: STAGE_STATE_FIXTURES[name]!,
    ...(STAGE_EXTRA_FIXTURES[name] ?? {}),
  };
}

function buildStageDifferencesFixture(): Record<string, unknown> {
  const hashes = STAGE_NAMES.map((_, index) => hashFor(index));
  const pairs: Record<string, unknown>[] = [];
  let pairIndex = 0;
  let minMismatch = Number.POSITIVE_INFINITY;
  let minDelta = Number.POSITIVE_INFINITY;
  for (let i = 0; i < STAGE_NAMES.length; i += 1) {
    for (let j = i + 1; j < STAGE_NAMES.length; j += 1) {
      const mismatchPixels = 600 + pairIndex * 37;
      const maxChannelDelta = 24 + (pairIndex % 11);
      pairIndex += 1;
      minMismatch = Math.min(minMismatch, mismatchPixels);
      minDelta = Math.min(minDelta, maxChannelDelta);
      pairs.push({
        a: STAGE_NAMES[i],
        b: STAGE_NAMES[j],
        consecutive: j === i + 1,
        mismatchPixels,
        mismatchRatio: mismatchPixels / (320 * 180),
        maxChannelDelta,
        hashA: hashes[i],
        hashB: hashes[j],
        hashesDiffer: true,
        passed: true,
      });
    }
  }
  return {
    pairs,
    consecutivePairs: pairs.filter((pair) => pair['consecutive'] === true),
    thresholds: { minMismatchPixels: 500, minMaxChannelDelta: 16 },
    minMismatchPixels: minMismatch,
    minMaxChannelDelta: minDelta,
    webgpuUniqueHashes: STAGE_NAMES.length,
    webgl2UniqueHashes: STAGE_NAMES.length,
    allPairsDiffer: true,
    note: 'fixture',
  };
}

function buildWalkTicksFixture(): Record<string, unknown>[] {
  const ticks: Record<string, unknown>[] = [];
  for (let tick = 1; tick <= 12; tick += 1) {
    ticks.push({
      tick,
      deltaMs: 80,
      totalAdvanceMs: tick * 80,
      clip: 'walk',
      frameIndex: tick === 5 ? 3 : tick % 4,
      changedFrame: true,
    });
  }
  return ticks;
}

function buildAnimationFixture(): Record<string, unknown> {
  const ticks = buildWalkTicksFixture();
  return {
    clips: {
      hero: {
        idle: { frames: 2, durationsMs: [300, 300], loop: true },
        walk: { frames: 4, durationsMs: [120, 120, 120, 120], loop: true },
      },
      npcIdle: { frames: 2, durationsMs: [300, 300], loop: true },
    },
    heroIdle: { worldFrame: 0, dialoguePartialFrame: 1, dialoguePartialElapsedMs: 420, dialoguePartialLoops: 0, frameChanged: true, usedToSprite: true },
    heroWalk: {
      totalTicks: 12,
      tickMs: 80,
      stageTick: 5,
      stageTickRecord: ticks[4],
      framesVisited: [0, 1, 2, 3],
      changedFrames: 12,
      finalGrid: { x: 4, y: 2 },
      finalHeroFrame: 0,
      finalHeroLoops: 2,
      finalMatchesMove: true,
      ticks,
      secondWalkTicks: ticks.slice(0, 6),
    },
    timeline: ticks,
    logEntries: 25,
    advanceMs: 4000,
    deterministic: { sameInputsSameFrames: true, note: 'fixture' },
  };
}

function buildTypewriterFixture(): Record<string, unknown> {
  return {
    partial: {
      text: 'Elder: Bandits stole our herbs and block the east road. Will you help?',
      totalChars: 70,
      visibleChars: 21,
      visibleText: 'Elder: Bandits stole ',
      isComplete: false,
      progress: 0.3,
      glyphs: 18,
      layoutLines: 1,
    },
    full: {
      nodeId: 'offer',
      text: 'Elder: Will you clear the east road and bring back peace?',
      totalChars: 57,
      visibleChars: 57,
      isComplete: true,
      progress: 1,
      glyphs: 47,
      choicesGlyphs: 17,
      choicesText: '1. Accept   2. Decline',
      layoutLines: 2,
      choicesLayoutLines: 1,
    },
    samples: [
      { anchor: 'before-text', visibleChars: 21, rpgVisibleChars: 21, rpgTextComplete: false },
      { anchor: 'offer-node', visibleChars: 57, rpgVisibleChars: 57, rpgTextComplete: true, awaitingChoice: true },
    ],
    rpgDialogueStates: [
      { anchor: 'before-text', visibleChars: 21 },
      { anchor: 'offer-node', visibleChars: 57 },
    ],
    control: {
      steps: [120, 240, 420, 1200],
      traceA: [6, 18, 39, 57],
      traceB: [6, 18, 39, 57],
      identical: true,
    },
    advanceLogTypewriterSamples: [
      { totalAdvanceMs: 420, deltaMs: 420, visibleChars: 21, isComplete: false },
      { totalAdvanceMs: 1620, deltaMs: 1200, visibleChars: 57, isComplete: true },
    ],
  };
}

function buildRpgFixture(): Record<string, unknown> {
  const action = (actorId: string, actionType: string, status: string): Record<string, unknown> => ({
    actorId,
    actionType,
    status,
    events: [],
  });
  const actions: Record<string, unknown>[] = [
    action('hero', 'skill', 'active'),
    action('bandit-camp', 'skill', 'active'),
    action('hero', 'defend', 'active'),
    action('bandit-camp', 'skill', 'active'),
    action('hero', 'item', 'active'),
    action('bandit-camp', 'skill', 'active'),
    action('hero', 'attack', 'active'),
    action('bandit-camp', 'skill', 'active'),
    action('hero', 'attack', 'active'),
    action('bandit-camp', 'attack', 'active'),
    action('hero', 'attack', 'victory'),
  ];
  const pathToElder = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 2, y: 0 },
    { x: 3, y: 0 },
    { x: 3, y: 1 },
    { x: 3, y: 2 },
    { x: 4, y: 2 },
  ];
  return {
    localization: {
      base: '@ventogame/rpg createWuxiaSampleDefs()',
      displayStrings: 'ASCII English overlay (built-in 5x7 font supports printable ASCII only)',
      businessSemanticsPreserved: true,
    },
    map: {
      id: 'village',
      width: 8,
      height: 6,
      tileTypeIds: ['grass', 'water', 'path'],
      tilesCount: 48,
      markerIds: ['village-elder', 'herbalist', 'bandit-camp', 'herb-field'],
    },
    exploration: {
      moveToElder: {
        path: pathToElder,
        steps: 6,
        finalPosition: { x: 4, y: 2 },
        arrived: true,
        reachedMarkers: [{ id: 'village-elder', kind: 'npc', position: { x: 3, y: 2 } }],
      },
      walk: { framesVisited: [0, 1, 2, 3], changedFrames: 12, finalMatchesMove: true, finalGrid: { x: 4, y: 2 }, ticks: 12, tickMs: 80 },
      secondWalk: {
        path: [{ x: 4, y: 2 }, { x: 4, y: 3 }, { x: 4, y: 4 }],
        steps: 2,
        finalPosition: { x: 4, y: 4 },
        arrived: true,
        ticks: 6,
      },
    },
    dialogue: {
      graphId: 'elder-dialogue',
      nodesVisited: ['start', 'offer', 'accept'],
      chosen: { nodeId: 'offer', choiceIndex: 0, choiceId: 'accept', choiceText: 'Accept' },
      finished: true,
      endNodeId: 'accept',
      questAccepted: true,
      dialogueVariables: { flags: { met_elder: true }, vars: {} },
      worldFlags: {},
      elderDialoguePartialView: { nodeId: 'start', visibleChars: 21, visibleText: 'Elder: Bandits stole ', text: 'Elder: Bandits stole our herbs and block the east road. Will you help?' },
      dialoguePanel: { mainLines: 2, choicesLines: 1, mainGlyphs: 47, choicesGlyphs: 17 },
    },
    combat: {
      encounterId: 'bandit-camp',
      enemyId: 'bandit',
      order: ['hero', 'bandit-camp'],
      actionsTotal: 11,
      actionsAtCombatStage: 8,
      rounds: 6,
      status: 'victory',
      actions,
      heroDamageDealt: [12, 8, 8, 8],
    },
    rewards: {
      exp: 50,
      gold: 30,
      items: [{ itemId: 'iron-sword', quantity: 1 }, { itemId: 'healing-salve', quantity: 2 }],
      levelUps: [],
      questDeltas: [{ questId: 'bandit-trouble', objectiveId: 'defeat-bandit', progress: 1, target: 1 }],
      endedPlayerHp: 42,
      endedPlayerMp: 21,
    },
    quest: {
      id: 'bandit-trouble',
      title: 'Bandit Trouble',
      status: 'active',
      progress: { 'defeat-bandit': 1, 'consult-herbalist': 0 },
      rewardClaimed: false,
    },
    player: { hp: 42, mp: 21, maxHp: 60, maxMp: 24, gold: 40, exp: 50, level: 1 },
    inventory: {
      capacity: 20,
      slotCount: 3,
      counts: { 'cloth-robe': 1, 'healing-salve': 3, 'iron-sword': 1 },
    },
    worldFlags: { 'defeated:bandit-camp': true },
    stageCombat: {
      actionsApplied: 8,
      round: 5,
      status: 'active',
      bandit: { name: 'Bandit', hp: 14, maxHp: 34 },
      hero: { hp: 46, mp: 21 },
      logLine: 'Bandit used Fierce Chop! -7 HP',
      actions: actions.slice(0, 8),
    },
  };
}

function buildScreenshotFixture(): Record<string, unknown> {
  const comparison = { passed: true, mismatchPixels: 0, maxChannelDelta: 0 };
  return {
    stage: 'reward',
    canvasToDataURL: {
      attempted: true,
      ok: true,
      bytes: 4567,
      pngSignatureOk: true,
      width: 320,
      height: 180,
      bitDepth: 8,
      colorType: 6,
      decoded: true,
      decodedPixelsMatch: true,
      mismatchPixels: 0,
      maxChannelDelta: 0,
      comparison,
    },
    offscreenPng: {
      bytes: 4567,
      pngSignatureOk: true,
      width: 320,
      height: 180,
      bitDepth: 8,
      colorType: 6,
      decoded: true,
      decodedPixelsMatch: true,
      mismatchPixels: 0,
      maxChannelDelta: 0,
      comparison,
    },
  };
}

function buildCleanupFixture(): Record<string, unknown> {
  const batchTotals = { sprites: 2000, batches: 48, drawCalls: 48, vertices: 8000, indices: 12000, pending: 0, disposed: true };
  return {
    destroyErrors: [],
    destroyedCount: 14,
    batchesDisposed: { webgpu: true, webgl2: true },
    batchPending: { webgpu: 0, webgl2: 0 },
    fontAtlasesDisposed: { webgpu: true, webgl2: true },
    screenTargetsDestroyed: { webgpu: true, webgl2: true },
    idempotentDispose: true,
    rawDeviceDestroyed: true,
    canvasUnconfigured: true,
    glErrorsAfterCleanup: [],
    batchTotals: { webgpu: batchTotals, webgl2: batchTotals },
  };
}

function buildProfileFixture(): Record<string, unknown> {
  const stages = STAGE_NAMES.map((name, index) => ({ name, renderedAtMs: 3 + index }));
  const spritesPerStage = STAGE_NAMES.map((name) => ({
    name,
    sprites: 51 + (name === 'reward' ? 3 : 4) + STAGE_UI_SPRITES[name]! + STAGE_GLYPHS[name]!,
    batches: 4,
    drawCalls: 4,
  }));
  return {
    framesRendered: 12,
    stages,
    totalStageRenderMs: 48,
    scenePassDrawCallsPerStage: 4,
    presentPassDrawCallsPerStage: 1,
    spritesPerStage,
    note: 'performance.now() JS timing in headless Chrome on this host; NOT a device performance baseline',
  };
}

function buildDiagnosticsFixture(): Record<string, unknown> {
  return {
    uncapturedErrors: [],
    errorScope: { pushed: true, popped: true, error: null, popError: null },
    deviceLostBeforeCleanup: null,
    deviceLostBeforeRawDestroy: null,
    glErrors: [],
    runtimeErrors: [],
    cleanup: buildCleanupFixture(),
  };
}

function buildAdapterFixture(): Record<string, unknown> {
  return {
    available: true,
    info: { vendor: 'fixture', architecture: 'fixture', device: 'fixture', description: 'fixture', isFallbackAdapter: false },
    features: ['rgba8unorm-storage'],
    limits: { maxTextureDimension2D: 8192 },
    preferredCanvasFormat: 'bgra8unorm',
    canvas: {
      width: 320,
      height: 180,
      context: 'webgpu',
      format: 'rgba8unorm',
      alphaMode: 'opaque',
      usageFlags: ['RENDER_ATTACHMENT', 'COPY_SRC'],
    },
  };
}

function buildWebgl2Fixture(): Record<string, unknown> {
  return {
    available: true,
    renderer: 'ANGLE (fixture)',
    version: 'WebGL 2.0 (fixture)',
    contextLost: false,
    canvas: { width: 320, height: 180, context: 'webgl2' },
    device: { backend: 'webgl2', featureLevel: 'L0', caps: {}, limits: {} },
  };
}

function buildDevicesFixture(): Record<string, unknown> {
  return {
    webgpu: { backend: 'webgpu', featureLevel: 'L0', caps: { shaderLanguage: ['wgsl'], extensions: [] }, limits: {} },
    webgl2: { backend: 'webgl2', featureLevel: 'L0', caps: { shaderLanguage: ['glsl-es-300'], extensions: [] }, limits: {} },
  };
}

function buildShaderFixture(): Record<string, unknown> {
  return {
    mode: 'build-time injected assets (no hand-written GLSL/WGSL, no runtime translation)',
    defines: { spriteShader: '__VENTO_SPRITE_SHADER__', spriteWgsl: '__VENTO_SPRITE_WGSL__' },
    wgsl: {
      source: 'assets/shaders/sprite-batch.wgsl',
      bytes: 4000,
      charLength: 4000,
      hash: '1234abcd',
      language: 'wgsl',
      entryPoints: ['vs_main', 'fs_main'],
      sharedVertexFragmentSource: true,
      vertexBindings: { uniformBlocks: 1, textures: 0 },
      fragmentBindings: { uniformBlocks: 0, textures: 1 },
    },
    glsl: {
      language: 'glsl-es-300',
      vertexBytes: 3000,
      fragmentBytes: 2000,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      vertexBindings: { uniformBlocks: 1, textures: 0 },
      fragmentBindings: { uniformBlocks: 0, textures: 1 },
      metaBytes: 500,
      files: ['sprite-batch.fragment.webgl2.glsl', 'sprite-batch.vertex.webgl2.glsl'],
    },
  };
}

function buildAtlasesFixture(): Record<string, unknown> {
  return {
    tileAtlas: {
      width: 96,
      height: 32,
      tiles: ['grass', 'path', 'water', 'building', 'tree'],
      topDownHash: 'abcdef0123456789',
      uploadBytes: 96 * 32 * 4,
      rowOrder: 'top-down authored → reverseRows → writeTexture row0=v0 (ADR-0026)',
      uvs: {},
    },
    characterAtlas: {
      width: 120,
      height: 96,
      frameWidth: 20,
      frameHeight: 24,
      frames: 6,
      frameLayout: 'frames 0..3 walk, 4..5 idle; rows hero/elder/bandit/herbalist',
      topDownHash: 'abcdef0123456790',
      uploadBytes: 120 * 96 * 4,
      opaquePixels: { hero: 272, elder: 268, bandit: 270, herbalist: 271 },
    },
    fontAtlas: {
      fontId: 'builtin-5x7',
      characters: 95,
      width: 253,
      height: 25,
      padding: 1,
      dataBytes: 253 * 25 * 4,
      dataHash: 'abcdef0123456791',
      rowOrder: 'bottom-up data (ADR-0026 row0=v0), uploaded verbatim by uploadFontAtlas',
    },
  };
}

function buildTilesFixture(): Record<string, unknown> {
  return {
    rpgMap: {
      id: 'village',
      width: 8,
      height: 6,
      tileTypeIds: ['grass', 'water', 'path'],
      tilesCount: 48,
      markerIds: ['village-elder', 'herbalist', 'bandit-camp', 'herb-field'],
      projection: {},
    },
    rendererProjection: { projection: 'isometric', tileWidth: 64, tileHeight: 32, elevationStep: 16, originX: 144, originY: 40, scale: 0.5 },
    projectionMatches: 48,
    projectionMismatches: 0,
    stats: { totalTiles: 51, emittedTiles: 51, culledTiles: 0, emptyTiles: 45, layers: 2 },
    decorCells: [],
    landmarks: new Array(7).fill({}),
  };
}

function buildCheckFixtures(excludeId?: string): Record<string, unknown>[] {
  return REQUIRED_CHECK_IDS.filter((id) => id !== excludeId).map((id) => ({
    id,
    group: id.split('.')[0],
    pass: true,
    detail: `fixture check ${id}`,
    expected: true,
    actual: true,
  }));
}

function buildPageFixture(): Record<string, unknown> {
  return {
    ok: true,
    checks: buildCheckFixtures(),
    adapter: buildAdapterFixture(),
    webgl2: buildWebgl2Fixture(),
    devices: buildDevicesFixture(),
    shader: buildShaderFixture(),
    atlases: buildAtlasesFixture(),
    tiles: buildTilesFixture(),
    assetUploads: {
      tileUploadBytes: 96 * 32 * 4,
      charUploadBytes: 120 * 96 * 4,
      fontDataHash: 'abcdef0123456791',
    },
    canvas: { width: 320, height: 180 },
    walkToElder: {
      pathToElder: [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 2, y: 0 },
        { x: 3, y: 0 },
        { x: 3, y: 1 },
        { x: 3, y: 2 },
        { x: 4, y: 2 },
      ],
      moveResult: { steps: 6, finalPosition: { x: 4, y: 2 }, arrived: true, reachedMarkers: [{ id: 'village-elder' }], path: [] },
      totalTicks: 12,
      tickMs: 80,
      stageTick: 5,
      framesVisited: [0, 1, 2, 3],
      changedFrames: 12,
      finalGrid: { x: 4, y: 2 },
      finalMatchesMove: true,
      ticks: buildWalkTicksFixture(),
    },
    dialogue: {
      graphId: 'elder-dialogue',
      nodesVisited: ['start', 'offer', 'accept'],
      chosen: { nodeId: 'offer', choiceIndex: 0, choiceId: 'accept', choiceText: 'Accept' },
      finished: true,
      endNodeId: 'accept',
      questAccepted: true,
      dialogueVariables: { flags: { met_elder: true }, vars: {} },
      dialoguePanel: { mainLines: 2, choicesLines: 1, mainGlyphs: 47, choicesGlyphs: 17 },
    },
    stages: STAGE_NAMES.map((_, index) => buildStageFixture(index)),
    stageDifferences: buildStageDifferencesFixture(),
    animation: buildAnimationFixture(),
    typewriter: buildTypewriterFixture(),
    rpg: buildRpgFixture(),
    screenshot: buildScreenshotFixture(),
    cleanup: buildCleanupFixture(),
    profile: buildProfileFixture(),
    diagnostics: buildDiagnosticsFixture(),
  };
}

function buildReportFixture(): Record<string, unknown> {
  const stages = STAGE_NAMES.map((_, index) => buildStageFixture(index));
  const checks = buildCheckFixtures();
  const stageDifferences = buildStageDifferencesFixture();
  return {
    spike: 'rpg-demo',
    evidenceLevel: EVIDENCE_LEVEL,
    ok: true,
    exitCode: 0,
    runtime: { bun: '1.0.0', platform: 'darwin', arch: 'arm64', chromeVersion: 'Chrome (fixture)' },
    browser: { path: '/tmp/fixture-chrome', version: 'Chrome (fixture)' },
    chromeFlags: ['--headless=new', '--enable-unsafe-webgpu', '--remote-debugging-port=0'],
    headless: true,
    pageUrl: 'http://127.0.0.1:12345/',
    shaderArtifacts: {
      dir: '/tmp/vento-rpg-demo-fixture/shaders',
      files: [
        { name: 'sprite-batch.vertex.webgl2.glsl', present: true, bytes: 3000 },
        { name: 'sprite-batch.fragment.webgl2.glsl', present: true, bytes: 2000 },
        { name: 'sprite-batch.webgl2.meta.json', present: true, bytes: 500 },
        { name: 'sprite-batch.wgsl', present: true, bytes: 4000 },
      ],
      allPresent: true,
      wgsl: { bytes: 4000, hash: '1234abcd' },
    },
    bundleBytes: 234567,
    durationMs: 3456,
    adapter: buildAdapterFixture(),
    webgl2: buildWebgl2Fixture(),
    devices: buildDevicesFixture(),
    shader: buildShaderFixture(),
    atlases: buildAtlasesFixture(),
    tiles: buildTilesFixture(),
    assetUploads: {
      tileUploadBytes: 96 * 32 * 4,
      charUploadBytes: 120 * 96 * 4,
      fontDataHash: 'abcdef0123456791',
    },
    canvas: { width: 320, height: 180 },
    walkToElder: {
      totalTicks: 12,
      stageTick: 5,
      tickMs: 80,
      framesVisited: [0, 1, 2, 3],
      changedFrames: 12,
      finalMatchesMove: true,
      moveResult: { steps: 6, finalPosition: { x: 4, y: 2 }, arrived: true },
      ticks: buildWalkTicksFixture(),
    },
    dialogue: {
      graphId: 'elder-dialogue',
      nodesVisited: ['start', 'offer', 'accept'],
      chosen: { nodeId: 'offer', choiceIndex: 0, choiceId: 'accept', choiceText: 'Accept' },
      finished: true,
      questAccepted: true,
      dialoguePanel: { mainLines: 2, choicesLines: 1, mainGlyphs: 47, choicesGlyphs: 17 },
    },
    stages,
    stageDifferences,
    animation: buildAnimationFixture(),
    typewriter: buildTypewriterFixture(),
    rpg: buildRpgFixture(),
    screenshot: buildScreenshotFixture(),
    cleanup: buildCleanupFixture(),
    profile: buildProfileFixture(),
    checks,
    summary: {
      stagesTotal: STAGE_NAMES.length,
      stagesPassed: STAGE_NAMES.length,
      checksTotal: checks.length,
      checksPassed: checks.length,
      uniqueStageHashesWebgpu: STAGE_NAMES.length,
      uniqueStageHashesWebgl2: STAGE_NAMES.length,
      minStageDiffMismatchPixels: stageDifferences['minMismatchPixels'],
      minStageDiffMaxChannelDelta: stageDifferences['minMaxChannelDelta'],
      stageDiffThresholdMismatchPixels: 500,
      allStagePairsDiffer: true,
      animationOk: true,
      typewriterOk: true,
      rpgOk: true,
      screenshotOk: true,
      cleanupOk: true,
      diagnosticsEmpty: true,
      wgslAssetHashMatch: true,
      evidenceLevel: EVIDENCE_LEVEL,
    },
    diagnostics: [],
    pageDiagnostics: {
      consoleLines: [],
      exceptions: [],
      page: buildDiagnosticsFixture(),
      wgslAssetHashMatch: true,
    },
  };
}

export function createRpgDemoPageFixture(): Record<string, unknown> {
  return buildPageFixture();
}

export function createRpgDemoReportFixture(): Record<string, unknown> {
  return buildReportFixture();
}

function cloneFixture<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function setAt(root: Record<string, unknown>, path: readonly (string | number)[], value: unknown): void {
  let current: unknown = root;
  for (let index = 0; index < path.length - 1; index += 1) {
    const key = path[index]!;
    if (typeof key === 'number') {
      current = (current as unknown[])[key];
    } else {
      current = (current as Record<string, unknown>)[key];
    }
  }
  const last = path[path.length - 1]!;
  if (typeof last === 'number') {
    (current as unknown[])[last] = value;
  } else {
    (current as Record<string, unknown>)[last] = value;
  }
}

export function runSelfTest(): { readonly passed: number; readonly failed: number; readonly failures: string[] } {
  const failures: string[] = [];
  let passed = 0;
  let failed = 0;
  const expectValid = (label: string, result: ValidationResult): void => {
    if (result.valid) passed += 1;
    else {
      failed += 1;
      failures.push(`${label}: expected valid, got invalid: ${result.errors.slice(0, 4).join('; ')}`);
    }
  };
  const expectInvalid = (label: string, result: ValidationResult, mustContain?: string): void => {
    if (!result.valid) {
      if (mustContain !== undefined && !result.errors.some((error) => error.includes(mustContain))) {
        failed += 1;
        failures.push(`${label}: invalid but no error containing ${JSON.stringify(mustContain)}: ${result.errors.slice(0, 4).join('; ')}`);
      } else {
        passed += 1;
      }
    } else {
      failed += 1;
      failures.push(`${label}: expected invalid, but validation passed`);
    }
  };

  expectValid('page fixture positive', validateRpgDemoPageResult(buildPageFixture()));
  const reportFixture = buildReportFixture();
  expectValid('report fixture positive', validateRpgDemoReport(reportFixture, 0));
  expectInvalid('report fixture exit code mismatch', validateRpgDemoReport(reportFixture, 1), 'exitCode');

  const mutatePage = (label: string, mutate: (page: Record<string, unknown>) => void, mustContain: string): void => {
    const page = cloneFixture(buildPageFixture());
    mutate(page);
    expectInvalid(`page mutation: ${label}`, validateRpgDemoPageResult(page), mustContain);
  };
  const mutateReport = (label: string, mutate: (report: Record<string, unknown>) => void, mustContain: string): void => {
    const report = cloneFixture(buildReportFixture());
    mutate(report);
    expectInvalid(`report mutation: ${label}`, validateRpgDemoReport(report, 0), mustContain);
  };

  mutatePage('stage mismatch pixels > 0 at tolerance 0', (page) => setAt(page, ['stages', 1, 'comparison', 'mismatchPixels'], 5), 'mismatchPixels');
  mutatePage('stage tolerance 2', (page) => setAt(page, ['stages', 1, 'comparison', 'tolerance'], 2), 'tolerance');
  mutatePage('stage maxChannelDelta 3 at tolerance 0', (page) => setAt(page, ['stages', 0, 'comparison', 'maxChannelDelta'], 3), 'maxChannelDelta');
  mutatePage('stage hashes differ', (page) => setAt(page, ['stages', 2, 'comparison', 'expectedHash'], hashFor(99)), 'hash');
  mutatePage('missing stage', (page) => {
    (page['stages'] as unknown[]).pop();
  }, 'stages');
  mutatePage('duplicate stage hash', (page) => setAt(page, ['stages', 1, 'webgpu', 'hash'], hashFor(0)), 'distinct');
  mutatePage('stage statsValid false', (page) => setAt(page, ['stages', 3, 'statsValid'], false), 'statsValid');
  mutatePage('stage graph skipped pass', (page) => setAt(page, ['stages', 4, 'webgpu', 'graph', 'skipped'], ['x']), 'skipped');
  mutatePage('stage present stats drawCalls 2', (page) => setAt(page, ['stages', 0, 'webgpu', 'presentStats', 'drawCalls'], 2), 'drawCalls');
  mutatePage('stage tile culled > 0', (page) => setAt(page, ['stages', 0, 'webgl2', 'tileStats', 'culledTiles'], 1), 'culledTiles');
  mutatePage('world hud line mismatch', (page) => setAt(page, ['stages', 0, 'state', 'hud', 'line1'], 'HP 1/1'), 'hud.line1');
  mutatePage('world tile landmark mismatch', (page) => setAt(page, ['stages', 0, 'tileLandmarks', 'webgpu', 'samples', 'water.top-wave', 'matches'], false), 'water.top-wave');
  mutatePage('walk stage tick frame wrong', (page) => setAt(page, ['stages', 1, 'state', 'hero', 'anim', 'frameIndex'], 0), 'frameIndex');
  mutatePage('walk stage grid wrong', (page) => setAt(page, ['stages', 1, 'state', 'walk', 'grid', 'x'], 4), 'walk.grid');
  mutatePage('dialogue-partial typewriter count wrong', (page) => setAt(page, ['stages', 2, 'state', 'typewriter', 'visibleChars'], 22), 'visibleChars');
  mutatePage('dialogue-partial glyph mismatch', (page) => setAt(page, ['stages', 2, 'textOrientation', 'webgpu', 'mismatches'], 1), 'mismatches');
  mutatePage('dialogue-partial flipped mismatches zero', (page) => setAt(page, ['stages', 2, 'textOrientation', 'webgl2', 'flippedMismatches'], 0), 'flippedMismatches');
  mutatePage('dialogue-full choices wrong', (page) => setAt(page, ['stages', 3, 'state', 'rpgDialogue', 'choices', 1, 'text'], 'Nope'), 'choices[1].text');
  mutatePage('dialogue-full main lines wrong', (page) => setAt(page, ['stages', 3, 'state', 'dialoguePanel', 'mainLines'], 1), 'mainLines');
  mutatePage('combat bandit hp wrong', (page) => setAt(page, ['stages', 4, 'state', 'combat', 'bandit', 'hp'], 13), 'bandit.hp');
  mutatePage('combat log line wrong', (page) => setAt(page, ['stages', 4, 'state', 'combat', 'logLine'], 'Bandit attacks.'), 'logLine');
  mutatePage('reward items line wrong', (page) => setAt(page, ['stages', 5, 'state', 'rewardPanel', 'itemsLine'], 'Got nothing'), 'itemsLine');
  mutatePage('reward characters count wrong', (page) => setAt(page, ['stages', 5, 'expected', 'characters'], 4), 'characters');
  mutatePage('stageDifferences threshold too high', (page) => setAt(page, ['stageDifferences', 'thresholds', 'minMismatchPixels'], 1000), 'mismatchPixels');
  mutatePage('stageDifferences allPairsDiffer false', (page) => setAt(page, ['stageDifferences', 'allPairsDiffer'], false), 'allPairsDiffer');
  mutatePage('stageDifferences missing pair', (page) => {
    (page['stageDifferences'] as Record<string, unknown>)['pairs'] = ((page['stageDifferences'] as Record<string, unknown>)['pairs'] as unknown[]).slice(0, 14);
  }, 'pairs');
  mutatePage('animation framesVisited missing frame', (page) => setAt(page, ['animation', 'heroWalk', 'framesVisited'], [0, 1, 2]), 'framesVisited');
  mutatePage('animation stage tick wrong', (page) => setAt(page, ['animation', 'heroWalk', 'stageTickRecord', 'frameIndex'], 0), 'stageTickRecord.frameIndex');
  mutatePage('typewriter partial count wrong', (page) => setAt(page, ['typewriter', 'partial', 'visibleChars'], 30), 'visibleChars');
  mutatePage('typewriter control traces differ', (page) => setAt(page, ['typewriter', 'control', 'traceB', 2], 40), 'trace');
  mutatePage('typewriter glyph counts equal', (page) => setAt(page, ['typewriter', 'partial', 'glyphs'], 47), 'glyphs');
  mutatePage('rpg rounds wrong', (page) => setAt(page, ['rpg', 'combat', 'rounds'], 5), 'rounds');
  mutatePage('rpg rewards exp wrong', (page) => setAt(page, ['rpg', 'rewards', 'exp'], 60), 'rewards.exp');
  mutatePage('rpg hero damage sum wrong', (page) => setAt(page, ['rpg', 'combat', 'heroDamageDealt'], [12, 8, 8, 4]), 'sum to 36');
  mutatePage('rpg final gold wrong', (page) => setAt(page, ['rpg', 'player', 'gold'], 30), 'player.gold');
  mutatePage('rpg quest progress wrong', (page) => setAt(page, ['rpg', 'quest', 'progress', 'defeat-bandit'], 0), 'quest.progress');
  mutatePage('rpg dialogue chosen wrong', (page) => setAt(page, ['rpg', 'dialogue', 'chosen', 'choiceId'], 'decline'), 'chosen');
  mutatePage('rpg exploration steps wrong', (page) => setAt(page, ['rpg', 'exploration', 'moveToElder', 'steps'], 5), 'moveToElder.steps');
  mutatePage('screenshot canvas mismatch', (page) => setAt(page, ['screenshot', 'canvasToDataURL', 'decodedPixelsMatch'], false), 'decodedPixelsMatch');
  mutatePage('screenshot offscreen mismatch', (page) => setAt(page, ['screenshot', 'offscreenPng', 'mismatchPixels'], 4), 'mismatchPixels');
  mutatePage('cleanup destroy errors', (page) => setAt(page, ['cleanup', 'destroyErrors'], ['boom']), 'destroyErrors');
  mutatePage('cleanup destroyedCount wrong', (page) => setAt(page, ['cleanup', 'destroyedCount'], 10), 'destroyedCount');
  mutatePage('cleanup idempotent false', (page) => setAt(page, ['cleanup', 'idempotentDispose'], false), 'idempotentDispose');
  mutatePage('diagnostics uncaptured error', (page) => setAt(page, ['diagnostics', 'uncapturedErrors'], ['GPU boom']), 'uncapturedErrors');
  mutatePage('diagnostics errorScope error', (page) => setAt(page, ['diagnostics', 'errorScope', 'error'], 'Validation'), 'errorScope');
  mutatePage('diagnostics deviceLost set', (page) => setAt(page, ['diagnostics', 'deviceLostBeforeCleanup'], { reason: 'lost' }), 'deviceLostBeforeCleanup');
  mutatePage('profile note missing disclaimer', (page) => setAt(page, ['profile', 'note'], 'fast'), 'performance baseline');
  mutatePage('font atlas characters wrong', (page) => setAt(page, ['atlases', 'fontAtlas', 'characters'], 94), 'characters');
  mutatePage('tile map projection mismatch', (page) => setAt(page, ['tiles', 'projectionMismatches'], 1), 'projectionMismatches');
  mutatePage('shader missing glsl language', (page) => setAt(page, ['shader', 'glsl', 'language'], 'glsl-es-100'), 'language');
  mutatePage('checks all-pass violation', (page) => setAt(page, ['checks', 0, 'pass'], false), 'must pass');
  mutatePage('checks missing required id', (page) => {
    page['checks'] = buildCheckFixtures('cleanup.resources');
  }, 'missing required check');
  mutatePage('checks duplicate id', (page) => {
    const checks = page['checks'] as Record<string, unknown>[];
    checks.push({ ...checks[0]! });
  }, 'duplicate');
  mutatePage('page ok false without error', (page) => {
    page['ok'] = false;
  }, 'error');

  const failedPage = cloneFixture(buildPageFixture());
  failedPage['ok'] = false;
  failedPage['error'] = 'stage x failed';
  expectValid('page fixture ok=false with error', validateRpgDemoPageResult(failedPage));

  const failedReport = cloneFixture(buildReportFixture());
  failedReport['ok'] = false;
  failedReport['exitCode'] = 1;
  failedReport['error'] = 'browser failed';
  expectValid('report fixture ok=false with error', validateRpgDemoReport(failedReport, 1));

  mutateReport('top-level page duplicate', (report) => {
    report['page'] = { ok: true };
  }, 'page');
  mutateReport('diagnostics non-empty', (report) => setAt(report, ['diagnostics'], ['something']), 'diagnostics');
  mutateReport('summary stagesPassed wrong', (report) => setAt(report, ['summary', 'stagesPassed'], 5), 'stagesPassed');
  mutateReport('summary wgsl hash mismatch flag', (report) => setAt(report, ['summary', 'wgslAssetHashMatch'], false), 'wgslAssetHashMatch');
  mutateReport('page diagnostics exceptions', (report) => setAt(report, ['pageDiagnostics', 'exceptions'], ['TypeError']), 'exceptions');
  mutateReport('shader artifacts missing file', (report) => {
    (report['shaderArtifacts'] as Record<string, unknown>)['files'] = [];
  }, 'shaderArtifacts.files');
  mutateReport('chrome flags disable gpu', (report) => {
    (report['chromeFlags'] as string[]).push('--disable-gpu');
  }, 'disable the GPU');
  mutateReport('wrong evidence level', (report) => setAt(report, ['evidenceLevel'], 'level-1'), 'evidenceLevel');

  return { passed, failed, failures };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

function printHelp(): void {
  console.log(`RPG Visual Demo spike JSON contract validator

Usage:
  bun run tools/spikes/rpg-demo/check-json.ts [--json] [--out <file>] [--headless=true|false] [--keep-temp]
      Spawns tools/spikes/rpg-demo/run.ts with the same args plus --json, verifies stdout is
      exactly one JSON object, validates the report and checks ok/exitCode agreement.
  bun run tools/spikes/rpg-demo/check-json.ts --report <file>
      Validates an existing report JSON file without launching Chrome.
  bun run tools/spikes/rpg-demo/check-json.ts --self-test
      Runs the positive fixture + negative mutation suite without launching Chrome.
  bun run tools/spikes/rpg-demo/check-json.ts --help
`);
}

async function runContractCheck(args: readonly string[]): Promise<number> {
  const proc = Bun.spawn([process.execPath, 'run', RUN_TS_FILE, ...args, '--json'], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (stderr.trim().length > 0) {
    console.error('--- run.ts stderr ---');
    console.error(stderr.trim());
    console.error('--- end stderr ---');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    console.error(`FAIL: stdout is not exactly one JSON object: ${errorMessage(error)}`);
    console.error(`stdout (first 400 chars): ${stdout.slice(0, 400)}`);
    return 1;
  }
  if (!isRecord(parsed)) {
    console.error('FAIL: stdout JSON is not an object');
    return 1;
  }
  const validation = validateRpgDemoReport(parsed, exitCode);
  const reportExit = parsed['exitCode'];
  const exitAgreement = reportExit === exitCode;
  if (!validation.valid || !exitAgreement) {
    console.error('FAIL: report contract validation failed');
    for (const error of validation.errors.slice(0, 30)) console.error(`  - ${error}`);
    if (!exitAgreement) console.error(`  - report exitCode ${String(reportExit)} != process exit ${exitCode}`);
    console.error(`stdout json ok=${String(parsed['ok'])} exit=${String(exitCode)}`);
    return 1;
  }
  const summary = isRecord(parsed['summary']) ? parsed['summary'] : {};
  console.log(
    `json ok (ok=${String(parsed['ok'])}, exit=${exitCode}, stages=${String(summary['stagesPassed'] ?? '?')}/${String(summary['stagesTotal'] ?? '?')}, checks=${String(summary['checksPassed'] ?? '?')}/${String(summary['checksTotal'] ?? '?')}, diagnostics=${Array.isArray(parsed['diagnostics']) ? parsed['diagnostics'].length : '?'})`,
  );
  // A valid failing report still exits with the child's code so CI sees the failure.
  return exitCode;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    return 0;
  }
  if (args.includes('--self-test')) {
    const result = runSelfTest();
    for (const failure of result.failures) console.error(`FAIL: ${failure}`);
    console.log(`self-test ${result.failed === 0 ? 'ok' : 'failed'}: ${result.passed} passed, ${result.failed} failed`);
    return result.failed === 0 ? 0 : 1;
  }
  const reportIndex = args.indexOf('--report');
  if (reportIndex >= 0) {
    const file = args[reportIndex + 1];
    if (file === undefined) {
      console.error('FAIL: --report requires a file path');
      return 1;
    }
    const absolute = resolve(process.cwd(), file);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(absolute, 'utf8'));
    } catch (error) {
      console.error(`FAIL: cannot read report JSON ${absolute}: ${errorMessage(error)}`);
      return 1;
    }
    const validation = validateRpgDemoReport(parsed);
    if (!validation.valid) {
      console.error(`report invalid: ${validation.errors.length} error(s)`);
      for (const error of validation.errors.slice(0, 30)) console.error(`  - ${error}`);
      return 1;
    }
    const ok = isRecord(parsed) ? parsed['ok'] === true : false;
    console.log(`report ok (${absolute}, ok=${String(ok)}, exit=${String(isRecord(parsed) ? parsed['exitCode'] : '?')})`);
    return 0;
  }
  return runContractCheck(args);
}

if (import.meta.main) {
  const exitCode = await main();
  process.exit(exitCode);
}
