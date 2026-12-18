# Contributing to NOMERA Shift

Start with a small reproducible example on a disposable project. For installation problems, include the Node and npm versions and whether the problem occurs from source or an archive. Follow [SECURITY](SECURITY.md) for sensitive reports.

For a proposed fix, describe the observed behavior, expected result and compatibility impact. Include a regression test. From the source root, with Node.js 24+, npm and Git available, run the following.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

Keep measurement workloads separate. Never attach a live project, private profile or full environment dump.

Maintainers review patches, preserve contributor attribution and include accepted changes in a future release. Submit only material you can license under the [MIT license](LICENSE).
