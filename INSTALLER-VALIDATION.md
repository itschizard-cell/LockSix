# Windows installer validation

The January 1, 2027 candidate passed the automated Windows NSIS build, signature-gate and lifecycle checks. Silent install, update-mode reinstall, uninstall and reinstall preserved synthetic data. The signed in-app update test installed 0.1.3 from 0.1.2, reopened the synthetic vault, relocked it and verified the primary vault and encrypted backup SHA-256 hashes were unchanged.

See [security validation](SECURITY-VALIDATION.md) for scope and [the Windows runbook](tests/windows/README.md) for reproducible checks.

The test installer is not Authenticode-signed for production. No real vault or production signing key was used. The public source snapshot does not include a setup executable, release feed or production release. A clean Windows manual acceptance test and production signing remain distribution gates.
