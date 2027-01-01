# Security scanning

Security scanning is one component of a defense-in-depth development process. It does not verify cryptographic design, operating-system isolation, recovery behavior or the security of an unlocked device.

## Scope

Scan the checked-out TypeScript and Rust source, lockfiles and CI/installer configuration. Exclude real vault files, browser exports, personal preferences, environment files, signing keys and build artifacts. Use an authorized private workspace when scanning private source.

## Reproducible baseline

From the repository root:

```powershell
npm ci
npm test
npm run build
npm audit --audit-level=high
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo audit --file src-tauri/Cargo.lock --deny warnings
```

Install cargo-audit separately if it is not available. Check the exact lockfiles and documented exceptions in `.cargo/audit.toml`. Record the source commit, audit date, tools/versions, applicable target platform and unresolved findings. A clean scanner result is not evidence that all dependencies are safe.

An optional third-party scanner such as Aikido can supplement these checks if authorized. Confirm Rust and TypeScript coverage, use current vendor setup documentation, and review data-sharing settings before supplying private source. Never commit or paste scanner API credentials into a report. For a previous scan, record the tested commit and keep results separate from current evidence.

See [dependency status](DEPENDENCY-STATUS.md), [security model](SECURITY.md), [validation record](SECURITY-VALIDATION.md), and the [Windows test runbook](tests/windows/README.md). Report suspected vulnerabilities using the disclosure instructions in SECURITY.md.
