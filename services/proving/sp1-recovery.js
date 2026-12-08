'use strict'
const path = require('node:path')
const { createHash } = require('node:crypto')
const grpc = require('@grpc/grpc-js')
const loader = require('@grpc/proto-loader')

const schema = loader.loadSync(path.join(__dirname, 'sp1-recovery.proto'))
const { ProverNetwork } = grpc.loadPackageDefinition(schema).network

async function requestDetails(requestId) {
  if (!/^0x[0-9a-f]{64}$/i.test(requestId)) throw Error('Invalid SP1 request ID')
  const client = new ProverNetwork('rpc.mainnet.succinct.xyz:443', grpc.credentials.createSsl())
  try {
    const response = await new Promise((resolve, reject) => {
      client.getProofRequestDetails({ requestId: Buffer.from(requestId.slice(2), 'hex') },
        { deadline: Date.now() + 15000 }, (err, result) => err ? reject(err) : resolve(result))
    })
    const record = response.request
    if (!record || '0x' + record.requestId?.toString('hex') !== requestId.toLowerCase()) {
      throw Error('SP1 returned a different request ID')
    }
    return record
  } finally { client.close() }
}

function failurePolicy(record, publicValues) {
  // Succinct mainnet enums: Unfulfillable=4, Executed=2, ProvingFailure=6.
  if ([5, 6].includes(record.fulfillmentStatus)) return 'review' // Reverted or expired
  if (record.fulfillmentStatus !== 4) return 'recover'
  if (record.executionStatus !== 2 || record.error !== 6) return 'review'
  if (!/^0x[0-9a-f]{64}$/i.test(publicValues)) return 'review'
  const expected = createHash('sha256').update(Buffer.from(publicValues.slice(2), 'hex')).digest()
  return record.publicValuesHash?.equals(expected) ? 'replace' : 'review'
}

module.exports = { requestDetails, failurePolicy }
