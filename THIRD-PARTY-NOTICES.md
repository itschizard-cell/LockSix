# Third-party notices

The project source is licensed under [MIT](LICENSE). Third-party components remain under their own licenses.

## Included third-party source

- [Tauri CLI NSIS installer template](src-tauri/installer/README.md), derived from Tauri CLI 2.12.1. Copyright (c) 2017–present Tauri Apps Contributors. The [MIT notice](src-tauri/installer/LICENSE-MIT.txt) is retained alongside the modified template.

## Dependencies obtained at build time

This source-only snapshot includes manifests and lockfiles but no vendored npm packages, Rust crates, WebView2 runtime, dependency binaries or built installer. Dependency licenses are not replaced by the repository MIT license. Locked npm direct dependencies declare:

| Package | Version | Declared license |
| --- | --- | --- |
| @tauri-apps/api | 2.12.1 | Apache-2.0 OR MIT |
| @tauri-apps/cli | 2.12.1 | Apache-2.0 OR MIT |
| jsdom | 30.1.2 | MIT |
| TypeScript | 5.9.3 | Apache-2.0 |
| Vite | 6.4.6 | MIT |

Rust dependencies and transitive versions are recorded in `src-tauri/Cargo.lock`; npm transitive versions are recorded in `package-lock.json`. Obtain the license texts and notices from the corresponding exact upstream packages. Before distributing any executable, produce a complete dependency/SBOM inventory for the actual Windows target and retain all required license and notice texts, including any applicable native/runtime components. A source-only review is not a binary redistribution clearance.

No decorative artwork or third-party service-logo assets are included.
