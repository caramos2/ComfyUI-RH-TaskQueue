/**
 * The in-page toast.
 *
 * The toast is the fallback for the case the desktop notification cannot
 * cover: the browser never granted the permission, or the user is looking
 * at a page where the system notification would be missed.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shouldToast } from '../../web/ui/toast.js'

test('the desktop notification takes over once the permission is granted', () => {
  assert.equal(
    shouldToast({ permissionState: 'granted', notifyEnabled: true }),
    false
  )
})

test('a muted plugin stays silent', () => {
  assert.equal(
    shouldToast({ permissionState: 'granted', notifyEnabled: false }),
    false
  )
  assert.equal(
    shouldToast({ permissionState: 'default', notifyEnabled: false }),
    false
  )
})

test('without the permission the toast says it', () => {
  assert.equal(
    shouldToast({ permissionState: 'default', notifyEnabled: true }),
    true
  )
  assert.equal(
    shouldToast({ permissionState: 'denied', notifyEnabled: true }),
    true
  )
})
