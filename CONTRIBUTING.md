# Contributing to mft167x

Thank you for your interest in contributing! This repository holds the protocol description
and the libraries for the Fluke 1672 / 1673 FC / 1674 FC testers.

## Repository layout

| Path | Content |
|---|---|
| `spec/` | Protocol description, Avro schema and recorded fixtures – the common reference for all languages |
| `python/` | uv workspace with the Python packages (`packages/mft167x`: library and CLI) |
| `typescript/` | TypeScript package `@the78mole/mft167x` (library and CLI) |

A change to the protocol should update `spec/protocol.md` and all implementations in the same
pull request.

## Development setup

### Prerequisites

- Python 3.10 or higher and [uv](https://github.com/astral-sh/uv)
- [pre-commit](https://pre-commit.com)
- Optional: a 1672 / 1673 FC / 1674 FC tester for tests on real hardware

### Python

```bash
git clone https://github.com/the78mole/mft167x.git
cd mft167x/python
uv sync --all-packages
uv run pytest --cov
uv run mft167x --help
```

### TypeScript

Needs Node.js 20 or higher.

```bash
cd mft167x/typescript
npm ci
npm test
npm run typecheck
npm run build && node dist/cli.js --help
```

### Pre-commit

```bash
pre-commit install
pre-commit run --all-files
```

### Dev container

If you use VS Code, open the repository and choose "Reopen in Container". Passing a USB
serial port into a container needs extra `runArgs` (e.g. `--device=/dev/ttyACM0`); for tests
on real hardware it is usually easier to work on the host.

## Tests

- Unit tests must run without hardware. Use the fake transports in the test suites or the
  recorded data in `spec/fixtures/`.
- Aim for at least 80 % coverage on new code; CI enforces this for both packages.
- If you test on real hardware, please note model, firmware and protocol version
  (`mft167x identify`) in the pull request.

## Commits and releases

We use [Conventional Commits](https://www.conventionalcommits.org/). Every commit to `main`
that touches a package creates a new release of that package:

| Commit | Version bump |
|---|---|
| `fix: …`, `docs: …`, `chore: …` | patch |
| `feat: …` | minor |
| `feat!: …`, `fix!: …`, `refactor!: …` | major |

Each language has its own tag namespace: `py/vX.Y.Z` for Python, `ts/vX.Y.Z` for TypeScript.

The TypeScript package is published to npm first; the tag and the GitHub release follow only if
that worked. A release run can be repeated safely, because it skips a version that is already on
npm and a release that already exists. Changes outside `typescript/` do not create a new version.

## Captures from real testers

Captures are very welcome, because they are the only way to learn which values the firmware
uses. Please remove customer names, addresses and serial numbers before sharing them.
