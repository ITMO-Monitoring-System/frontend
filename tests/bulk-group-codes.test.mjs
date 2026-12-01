import assert from 'node:assert/strict'
import test from 'node:test'
import { parseBulkGroupCodes, MAX_BULK_GROUP_CODES } from '../src/utils/bulkGroupCodes.ts'

test('pasted groups keep order and report repeated and invalid codes', () => {
  const maxLength = 'Г'.repeat(25)
  const { codes, skipped, overLimit } = parseBulkGroupCodes(
    ' P3215, \r\n P3216 \n P3215, , bad/code, ' + maxLength + ', ' + maxLength + 'Й',
  )
  assert.deepEqual(codes, ['P3215', 'P3216', maxLength])
  assert.deepEqual(skipped.map(({ code }) => code), ['P3215', 'bad/code', maxLength + 'Й'])
  assert.equal(overLimit, false)
})

test('batch limit counts nonempty entries before deduplication', () => {
  const input = Array(MAX_BULK_GROUP_CODES).fill('P3215').join(',')
  assert.equal(parseBulkGroupCodes(input).overLimit, false)
  assert.equal(parseBulkGroupCodes(input + ', P3215').overLimit, true)
  assert.deepEqual(parseBulkGroupCodes(' , \n , \r\n '), {
    codes: [],
    skipped: [],
    overLimit: false,
  })
})
