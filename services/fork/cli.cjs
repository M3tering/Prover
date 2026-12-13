'use strict'
const fs = require('node:fs/promises')
const path = require('node:path')
const { parseArgs } = require('node:util')
const { spawn } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const { AbiCoder, Contract, JsonRpcProvider, getAddress, getBytes, keccak256, toQuantity, ZeroAddress } = require('ethers')
const { snapshot } = require('./snapshot.cjs')
const { identity } = require('./target.cjs')
const { stage, advance, fresh, preflight } = require('./deploy.cjs')

function runHost(mode) {
  return new Promise((resolve,reject) => {
    const child = spawn(process.env.GENESIS_HOST,['genesis-proof',mode],{stdio:'inherit'})
    child.on('error',reject)
    child.on('exit',code => code === 0 ? resolve() : reject(Error('Genesis proof processing failed')))
  })
}
async function follow(db,rpc,manifest,name) {
  for (;;) {
    const row = await db.one('SELECT status,child,tx_hash FROM rollup_forks WHERE name=$1',[name])
    if (row.status === 'failed') throw Error('Deployment failed or was replaced; the parent remains active')
    if (row.status === 'active') {
      console.log(JSON.stringify({name,child:row.child,transaction:row.tx_hash,status:'activated'})); return
    }
    await advance(db,rpc,manifest)
    await delay(12000)
  }
}
async function main() {
  const name=process.argv[2], out=process.env.FORK_OUTPUT
  const {values} = parseArgs({args:process.argv.slice(3),options:{ block:{type:'string'},ids:{type:'string'},prove:{type:'boolean'},broadcast:{type:'boolean'} }})
  if (values.prove && values.broadcast) throw Error('Choose --prove or --broadcast')
  const manifest=JSON.parse(await fs.readFile(path.join(process.env.PROVER_RELEASE_DIR,'fork-rollup.json')))
  const pgp=require('pg-promise')(), db=pgp(process.env.DATABASE_URL)
  const rpc=new JsonRpcProvider(process.env.RPC_URL)
  try {
    const current=await identity(db)
    if ((await rpc.getNetwork()).chainId !== BigInt(current.chain_id)) throw Error('Wrong Ethereum network')
    const previous=await db.oneOrNone('SELECT name,child,tx_hash,status FROM rollup_forks WHERE name=$1',[name])
    if (previous) {
      if (values.broadcast) return await follow(db,rpc,manifest,name)
      console.log(JSON.stringify(previous)); return
    }
    const file=path.join(out,'snapshot.json')
    let snap
    try { snap=JSON.parse(await fs.readFile(file)) } catch(e) { if(e.code !== 'ENOENT') throw e }
    const requested=values.block === undefined ? undefined : BigInt(values.block)
    if (requested !== undefined && requested < 0n) throw Error('Invalid snapshot block')
    if (!snap) {
      const finalized=await rpc.send('eth_getBlockByNumber',['finalized',false])
      if (requested !== undefined && requested > BigInt(finalized.number)) throw Error('Choose a finalized block')
      const block=requested === undefined ? finalized : await rpc.send('eth_getBlockByNumber',[toQuantity(requested),false])
      if (!block) throw Error('Snapshot block unavailable')
      await snapshot(rpc,getAddress(current.rollup),block,values.ids ? JSON.parse(values.ids) : undefined,out,current.chain_id)
      snap=JSON.parse(await fs.readFile(file))
    }
    if (snap.parent.toLowerCase() !== current.rollup || snap.chainId !== current.chain_id ||
        (requested !== undefined && BigInt(snap.blockNumber)!==requested)) throw Error('Named snapshot belongs to another parent, chain or block; choose a different name')
    const expected=AbiCoder.defaultAbiCoder().encode(['address','bytes32','uint256','bytes32'],[snap.parent,snap.blockHash,snap.length,keccak256(snap.records)])
    if (snap.publicValues !== expected) throw Error('Constructor values differ from saved snapshot')
    await fresh(rpc,snap)
    console.log(`Fork ${name}: parent ${snap.parent}, block ${snap.blockNumber}, ${snap.length} words, ${getBytes(snap.records).length/36} occupied`)
    if (!values.prove && !values.broadcast) { await runHost('check'); return }
    const gateway=new Contract(manifest.verifier,['function routes(bytes4) view returns(address,bool)'],rpc)
    const [verifier,frozen]=await gateway.routes('0x4388a21c')
    if (verifier===ZeroAddress || frozen) throw Error('SP1 Groth16 verifier route unavailable')
    if (values.broadcast) await preflight(rpc,manifest,snap,process.env)
    await runHost('prove') // verifies cached proofs and resumes an outstanding request
    if (!values.broadcast) { console.log('Verified proof and constructor state saved in '+out); return }
    const proof=(await fs.readFile(path.join(out,'proof.hex'),'utf8')).trim()
    while (!await stage(db,rpc,manifest,name,snap,proof)) await delay(3000)
    await follow(db,rpc,manifest,name)
  } finally { rpc.destroy(); pgp.end() }
}
main().catch(e=>{ console.error('Fork stopped:',e.shortMessage || (e.code ? String(e.code) : e.message));process.exitCode=1 })
