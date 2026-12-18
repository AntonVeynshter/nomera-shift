# Credits and third-party notices

NOMERA Shift and the adapted game tools are by AntonVeynshter. The project and adapted game integration code are covered by the [MIT license](LICENSE). The image writer, observer transport and ordinary observer contracts retain attribution to their author.

The npm archive bundles the packages below, including their upstream LICENSE files. The source distribution installs the versions recorded in package-lock.json. Keep these notices and the complete dependency licenses with redistributed copies.

| Runtime package | Version | Notice in the installed package |
| --- | --- | --- |
| @modelcontextprotocol/server | 2.4.0 | `node_modules/@modelcontextprotocol/server/LICENSE` |
| @modelcontextprotocol/core | 2.4.0 | `node_modules/@modelcontextprotocol/core/LICENSE` |
| zod | 4.6.7 | `node_modules/zod/LICENSE` |

Both SDK packages declare Apache-2.0 and include the upstream licensing transition notice covering earlier MIT contributions. Zod declares MIT. The MCP client is used for development and tests. Node, npm and Git are separate prerequisites and retain their own licenses.

The npm package and managed releases bundle an English-only selection of Zod. They retain its MIT license, English messages and runtime code. The locale indexes are adapted to expose only English. Upstream development tests and other locales stay outside the runtime bundle. Source developers install the original dependencies from the lockfile.
