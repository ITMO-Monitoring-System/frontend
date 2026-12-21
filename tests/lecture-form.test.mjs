import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyLectureDraft, lectureDraftNeedsReview, lectureFormValues, readLectureDraft,
} from '../src/utils/lectureForm.ts'

const original = lectureFormValues({
  date: '2031-10-01T09:00:00Z',
  subject_id: 3,
  duration_minutes: 90,
  room: '101',
  camera: '',
  department_ids: [1],
  group_ids: ['G1'],
})

test('a stale draft transfers only changed fields onto the current lecture', () => {
  const draft = readLectureDraft(JSON.stringify({
    base: original,
    values: { ...original, duration: '75' },
  }))
  const current = { ...original, room: '205', departmentIds: [2], groupOverrides: { 2: ['G2'] } }

  assert.equal(lectureDraftNeedsReview(draft, original), false)
  assert.equal(lectureDraftNeedsReview(draft, current), true)
  assert.deepEqual(applyLectureDraft(draft, current), { ...current, duration: '75' })
})

const scheduled = { ...original, date: '2027-01-21T10:30' }

for (const [scenario, draftDate, currentDate, expected] of [
  ['time edit keeps the rescheduled day', '2027-01-21T11:30', '2027-01-22T10:30', '2027-01-22T11:30'],
  ['day edit keeps the new start time', '2027-01-22T10:30', '2027-01-21T11:30', '2027-01-22T11:30'],
  ['explicit time edit wins a time conflict', '2027-01-21T11:30', '2027-01-22T12:30', '2027-01-22T11:30'],
  ['both edits transfer together', '2027-01-23T09:00', '2027-01-22T11:30', '2027-01-23T09:00'],
  ['cleared start time stays blank', '2027-01-21T', '2027-01-22T10:30', '2027-01-22T'],
  ['cleared day stays blank', 'T10:30', '2027-01-21T11:30', 'T11:30'],
  ['empty schedule stays blank', '', '2027-01-22T11:30', ''],
]) {
  test(`stale lecture draft: ${scenario}`, () => {
    const draft = readLectureDraft(JSON.stringify({
      base: scheduled,
      values: { ...scheduled, date: draftDate },
    }))
    const current = { ...scheduled, date: currentDate, room: '205' }

    assert.equal(lectureDraftNeedsReview(draft, current), true)
    assert.deepEqual(applyLectureDraft(draft, current), { ...current, date: expected })
  })
}

test('a draft group change carries the selected departments and groups together', () => {
  const selection = { departmentIds: [2], groupOverrides: {} }
  const draft = { base: original, values: { ...original, ...selection } }
  const current = { ...original, room: '205' }

  assert.deepEqual(applyLectureDraft(draft, current), { ...current, ...selection })
})

test('older drafts are still readable and require review for an existing lecture', () => {
  const values = { ...original, duration: '75' }
  const draft = readLectureDraft(JSON.stringify(values))

  assert.deepEqual(draft, { base: null, values })
  assert.equal(lectureDraftNeedsReview(draft, original), true)
  assert.equal(applyLectureDraft(draft, original), draft.values)
  assert.equal(readLectureDraft(JSON.stringify({ base: original })), null)
})
