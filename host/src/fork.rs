use super::*;
use std::path::PathBuf;

// The lock also protects standalone CLI commands from committing on the old
// target while the worker is activating a fork. Keep the connection alive.
pub async fn active_target() -> Result<(Option<tokio_postgres::Client>, Address)> {
    let configured: Address = required("ROLLUP_ADDRESS")?.parse()?;
    let Ok(url) = std::env::var("DATABASE_URL") else {
        return Ok((None, configured));
    };
    let (client, conn) = tokio_postgres::connect(&url, tokio_postgres::NoTls).await?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    client
        .query_one("SELECT pg_advisory_lock_shared(72034392)", &[])
        .await?;
    let row = client.query_one("SELECT chain_id,rollup,bootstrap_rollup,EXISTS(SELECT 1 FROM rollup_forks WHERE status='pending') FROM node_identity WHERE singleton", &[]).await?;
    let active: Address = row.get::<_, String>(1).parse()?;
    let bootstrap: Address = row.get::<_, String>(2).parse()?;
    ensure!(
        row.get::<_, String>(0) == required("CHAIN_ID")?
            && (configured == active || configured == bootstrap),
        "database target mismatch"
    );
    ensure!(!row.get::<_, bool>(3), "fork deployment awaiting finality");
    Ok((Some(client), active))
}

fn release() -> PathBuf {
    std::env::var_os("PROVER_RELEASE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            if Path::new("/opt/m3tering/release").is_dir() {
                "/opt/m3tering/release".into()
            } else {
                Path::new(env!("CARGO_MANIFEST_DIR")).join("../release")
            }
        })
}

pub fn command() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(2).collect();
    if args.is_empty() || args.iter().any(|a| a == "--help") {
        println!("Usage: m3tering-prover fork NAME [--block NUMBER] [--ids JSON_ARRAY] [--prove | --broadcast]\nDefault: prepare and verify a finalized parent snapshot. --broadcast proves, deploys and switches this node to the child.");
        return Ok(());
    }
    let name = &args[0];
    ensure!(
        name.len() <= 80
            && !name.is_empty()
            && name.as_bytes()[0].is_ascii_alphanumeric()
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
        "invalid fork name"
    );
    let dir =
        PathBuf::from(std::env::var("FORK_DIR").unwrap_or_else(|_| "forks".into())).join(name);
    std::fs::create_dir_all(&dir)?;
    let dir = dir.canonicalize()?;
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join(".lock"))?;
    lock.try_lock_exclusive()
        .context("another invocation is working on this fork")?;
    let script = if Path::new("/app/fork/cli.cjs").exists() {
        PathBuf::from("/app/fork/cli.cjs")
    } else {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../services/fork/cli.cjs")
    };
    ensure!(
        std::process::Command::new("node")
            .arg(script)
            .args(&args)
            .env("FORK_OUTPUT", dir)
            .env("GENESIS_HOST", std::env::current_exe()?)
            .env("PROVER_RELEASE_DIR", release().canonicalize()?)
            .status()?
            .success(),
        "fork command failed"
    );
    Ok(())
}

#[cfg(feature = "proving")]
pub async fn proof() -> Result<()> {
    use sp1_sdk::{Elf, HashableKey, Prover, ProverClient, ProvingKey, SP1Stdin};
    let out = PathBuf::from(required("FORK_OUTPUT")?);
    let snapshot: Value = serde_json::from_slice(&std::fs::read(out.join("snapshot.json"))?)?;
    let expected = hex::decode(
        snapshot["publicValues"]
            .as_str()
            .context("missing statement")?
            .strip_prefix("0x")
            .context("invalid statement")?,
    )?;
    ensure!(expected.len() == 128, "invalid genesis statement length");
    let release = release();
    let manifest: Value =
        serde_json::from_slice(&std::fs::read(release.join("fork-rollup.json"))?)?;
    let elf = Elf::from(std::fs::read(release.join("genesis.elf"))?);
    let mut stdin = SP1Stdin::new();
    stdin.write_slice(&std::fs::read(out.join("witness.rlp"))?);
    if std::env::args().nth(2).as_deref() == Some("check") {
        let client = ProverClient::builder().light().build().await;
        let (values, _) = client
            .execute(elf, stdin)
            .cycle_limit(env_u64("MAX_PROVER_CYCLES", 100_000_000)?)
            .await?;
        ensure!(
            values.as_slice() == expected,
            "guest rejected constructor state"
        );
        return Ok(());
    }
    ensure!(
        std::env::args().nth(2).as_deref() == Some("prove"),
        "expected check or prove"
    );
    let client = network_client().await?;
    let pk = client.setup(elf.clone()).await?;
    ensure!(
        Some(pk.verifying_key().bytes32().as_str()) == manifest["genesisVkey"].as_str(),
        "wrong genesis ELF"
    );
    let proof = network_proof(&client, &pk, elf, stdin, &expected, &out, false, async {
        Ok(())
    })
    .await?;
    let tmp = out.join("proof.hex.tmp");
    std::fs::write(&tmp, format!("0x{}", hex::encode(proof.bytes())))?;
    std::fs::rename(tmp, out.join("proof.hex"))?;
    Ok(())
}
