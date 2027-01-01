# Asset licensing

The repository's [MIT license](LICENSE) covers project source code and documentation, subject to preserved third-party notices. This plain portfolio candidate removes third-party or unresolved bundled artwork from the checked-out tree.

| Asset group | Status |
| --- | --- |
| Illustrated themes and Orion artwork | Removed from this build, including source CSS references and picker options. |
| Service-logo PNGs | Removed from this build. Legacy icon metadata remains readable and renders initials; no stored vault data is rewritten. |
| Application/installer icon | New original geometric lock design in [app-icon.svg](app-icon.svg), with raster and Windows ICO variants derived from that source. No external image, font or branding asset. Included under the repository license. |
| Plain light/dark palettes | Source CSS only, no image assets. |
| User-supplied or expressly fetched website icons | Not bundled; stored locally as part of users' encrypted vaults. User is responsible for onward redistribution. |

This source snapshot excludes earlier artwork, old history and releases. The retained [installer template license](src-tauri/installer/LICENSE-MIT.txt) identifies the Tauri contributors. See [third-party notices](THIRD-PARTY-NOTICES.md) for dependency and distribution boundaries.

No production binary is included or authorized for distribution by this document.
