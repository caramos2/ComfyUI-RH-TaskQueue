/**
 * Partial freezing: the resolution and the duration stay, the rest follows
 * the canvas, the seed is replaced.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyPartialFreeze,
  collectLockedFields,
  isLockedField,
  isSeedField,
  randomSeed,
} from '../../web/core/lock_policy.js'

const snapshot = {
  '10': { class_type: 'EmptyLatentImage', inputs: { width: 1280, height: 720, batch_size: 1 } },
  '20': { class_type: 'KSampler', inputs: { seed: 111, steps: 25, cfg: 1.0 } },
  '30': { class_type: 'MiniMaxH3Director', inputs: { total_frames: 124, frame_rate: 24 } },
}

const current = {
  '10': { class_type: 'EmptyLatentImage', inputs: { width: 1920, height: 1080, batch_size: 2 } },
  '20': { class_type: 'KSampler', inputs: { seed: 222, steps: 30, cfg: 1.5 } },
  '30': { class_type: 'MiniMaxH3Director', inputs: { total_frames: 242, frame_rate: 24 } },
}

test('the resolution and the duration are recognized', () => {
  assert.equal(isLockedField('width'), true)
  assert.equal(isLockedField('total_frames'), true)
  assert.equal(isLockedField('steps'), false)
  assert.equal(isSeedField('seed'), true)
  assert.equal(isSeedField('noise_seed'), true)
  assert.equal(isSeedField('steps'), false)
})

test('the locked fields are collected per node', () => {
  const locked = collectLockedFields(snapshot)
  assert.equal(locked['10.width'], 1280)
  assert.equal(locked['10.height'], 720)
  assert.equal(locked['30.total_frames'], 124)
  assert.equal(locked['20.seed'], undefined)
})

test('the locked fields keep the value from the submit', () => {
  const locked = collectLockedFields(snapshot)
  const out = applyPartialFreeze(snapshot, current, { locked, seedPolicy: 'random' })
  assert.equal(out['10'].inputs.width, 1280)
  assert.equal(out['10'].inputs.height, 720)
  assert.equal(out['30'].inputs.total_frames, 124)
})

test('the other fields follow the canvas', () => {
  const locked = collectLockedFields(snapshot)
  const out = applyPartialFreeze(snapshot, current, { locked, seedPolicy: 'random' })
  assert.equal(out['10'].inputs.batch_size, 2)
  assert.equal(out['20'].inputs.steps, 30)
  assert.equal(out['20'].inputs.cfg, 1.5)
})

test('the seed is replaced on every run', () => {
  const locked = collectLockedFields(snapshot)
  const first = applyPartialFreeze(snapshot, current, { locked, seedPolicy: 'random' })
  const second = applyPartialFreeze(snapshot, current, { locked, seedPolicy: 'random' })
  assert.notEqual(first['20'].inputs.seed, 111)
  assert.notEqual(second['20'].inputs.seed, 111)
  assert.notEqual(first['20'].inputs.seed, second['20'].inputs.seed)
})

test('the seed can follow the canvas', () => {
  const locked = collectLockedFields(snapshot)
  const out = applyPartialFreeze(snapshot, current, { locked, seedPolicy: 'canvas' })
  assert.equal(out['20'].inputs.seed, 222)
})

test('the seed can stay as it was', () => {
  const locked = collectLockedFields(snapshot)
  const out = applyPartialFreeze(snapshot, current, { locked, seedPolicy: 'fixed' })
  assert.equal(out['20'].inputs.seed, 111)
})

test('a field the canvas lost keeps the snapshot value', () => {
  const locked = collectLockedFields(snapshot)
  const withoutBatch = { ...current, '10': { inputs: { width: 1920, height: 1080 } } }
  const out = applyPartialFreeze(snapshot, withoutBatch, { locked, seedPolicy: 'fixed' })
  assert.equal(out['10'].inputs.batch_size, 1)
})

test('the node type is kept', () => {
  const locked = collectLockedFields(snapshot)
  const out = applyPartialFreeze(snapshot, current, { locked, seedPolicy: 'fixed' })
  assert.equal(out['20'].class_type, 'KSampler')
})

test('a random seed fits into the safe integer range', () => {
  const value = randomSeed()
  assert.ok(value >= 0)
  assert.ok(Number.isSafeInteger(value))
})
