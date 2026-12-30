//! EIP-1186 inclusion witnesses. Paths share an indexed pool of RLP storage nodes.
use alloy_primitives::{keccak256, Address, Bytes, B256, U256};
use alloy_rlp::{Decodable, Rlp, RlpDecodable, RlpEncodable};
use alloy_trie::{nodes::TrieNode, proof::verify_proof, Nibbles, TrieAccount, KECCAK_EMPTY};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Anchor {
    pub number: u64,
    pub header: Bytes,
    pub account: Bytes,
    pub account_proof: Vec<Bytes>,
    pub storage: BTreeMap<u64, Vec<Bytes>>,
}

#[derive(RlpEncodable, RlpDecodable)]
pub struct Proof {
    pub header: Bytes,
    pub account: Bytes,
    pub account_proof: Vec<Bytes>,
    pub nodes: Vec<Bytes>,
    pub paths: Vec<Vec<u32>>,
}

pub fn key_slot(id: u64) -> B256 {
    let mut preimage = [0; 64];
    preimage[24..32].copy_from_slice(&id.to_be_bytes());
    preimage[63] = 1; // publicKey mapping, Solidity slot 1
    keccak256(preimage)
}

impl Anchor {
    pub fn proof(&self, ids: impl Iterator<Item = u64>) -> Result<Proof, String> {
        let mut nodes = Vec::new();
        let mut indices = BTreeMap::new();
        let mut paths = Vec::new();
        for id in ids {
            let path = self.storage.get(&id).ok_or("missing key proof")?;
            paths.push(
                path.iter()
                    .map(|n| {
                        *indices.entry(n).or_insert_with(|| {
                            nodes.push(n.clone());
                            (nodes.len() - 1) as u32
                        })
                    })
                    .collect(),
            );
        }
        Ok(Proof {
            header: self.header.clone(),
            account: self.account.clone(),
            account_proof: self.account_proof.clone(),
            nodes,
            paths,
        })
    }
}
impl Proof {
    pub fn root(&self, rollup: Address, number: u64) -> Result<B256, &'static str> {
        // Parse the stable prefix only. The public digest binds *every* header byte.
        let mut h = Rlp::new(&self.header).map_err(|_| "header")?;
        for _ in 0..3 {
            h.get_next::<Bytes>()
                .map_err(|_| "header")?
                .ok_or("short header")?;
        }
        let state = h
            .get_next::<B256>()
            .map_err(|_| "root")?
            .ok_or("missing root")?;
        for _ in 0..4 {
            h.get_next::<Bytes>()
                .map_err(|_| "header")?
                .ok_or("short header")?;
        }
        if h.get_next::<u64>().map_err(|_| "number")? != Some(number) {
            return Err("anchor number");
        }
        let account = TrieAccount::decode(&mut &self.account[..]).map_err(|_| "account")?;
        if account.code_hash == KECCAK_EMPTY {
            return Err("no Rollup code");
        }
        verify_proof(
            state,
            Nibbles::unpack(keccak256(rollup)),
            Some(alloy_rlp::encode(account)),
            &self.account_proof,
        )
        .map_err(|_| "invalid account proof")?;
        Ok(account.storage_root)
    }
    pub fn storage(&self, root: B256) -> StorageProofs<'_> {
        StorageProofs {
            proof: self,
            root,
            nodes: vec![None; self.nodes.len()],
        }
    }
}

/// One cache per authenticated account. A hit saves Keccak and RLP decoding,
/// never the parent hash check or the meter-specific traversal.
pub struct StorageProofs<'a> {
    proof: &'a Proof,
    root: B256,
    nodes: Vec<Option<(B256, TrieNode)>>,
}

impl StorageProofs<'_> {
    pub fn verify(&mut self, index: usize, id: u64, key: &[u8; 32]) -> Result<(), &'static str> {
        let path = self.proof.paths.get(index).ok_or("missing path")?;
        if path.is_empty() || path.len() > 65 {
            return Err("invalid path");
        }
        let address = Nibbles::unpack(keccak256(key_slot(id)));
        let mut depth = 0;
        let mut expected = self.root;
        for (pos, &node) in path.iter().enumerate() {
            let i = node as usize;
            let entry = self.nodes.get_mut(i).ok_or("invalid node index")?;
            if entry.is_none() {
                let mut raw = &self.proof.nodes[i][..];
                if (pos != 0 && raw.len() < 32) || keccak256(raw) != expected {
                    return Err("invalid node hash");
                }
                let decoded = TrieNode::decode(&mut raw).map_err(|_| "invalid trie node")?;
                if !raw.is_empty() {
                    return Err("trailing trie bytes");
                }
                *entry = Some((expected, decoded));
            }
            let (hash, decoded) = entry.as_ref().unwrap();
            if *hash != expected {
                return Err("wrong parent reference");
            }
            let child = match decoded {
                TrieNode::Branch(b) => {
                    let nibble = address.get(depth).ok_or("branch past end")?;
                    if !b.state_mask.is_bit_set(nibble) {
                        return Err("absent key");
                    }
                    depth += 1;
                    let before = b.state_mask.get() & ((1u16 << nibble) - 1);
                    &b.stack[before.count_ones() as usize]
                }
                TrieNode::Extension(e) => {
                    if e.key.is_empty() || !address.slice(depth..).starts_with(&e.key) {
                        return Err("wrong extension");
                    }
                    depth += e.key.len();
                    &e.child
                }
                TrieNode::Leaf(l) => {
                    if pos + 1 != path.len()
                        || address.slice(depth..) != l.key
                        || l.value != alloy_rlp::encode(U256::from_be_bytes(*key))
                    {
                        return Err("wrong key leaf");
                    }
                    return Ok(());
                }
                TrieNode::EmptyRoot => return Err("empty storage"),
            };
            if let Some(hash) = child.as_hash() {
                expected = hash;
            } else {
                // Very short values can lead to embedded children. Preserve
                // Alloy's canonical traversal for that uncommon representation.
                if path.iter().any(|&n| n as usize >= self.proof.nodes.len()) {
                    return Err("invalid node index");
                }
                return verify_proof(
                    self.root,
                    address,
                    Some(alloy_rlp::encode(U256::from_be_bytes(*key))),
                    path.iter().map(|&n| &self.proof.nodes[n as usize]),
                )
                .map_err(|_| "invalid inline proof");
            }
        }
        Err("incomplete path")
    }
}
