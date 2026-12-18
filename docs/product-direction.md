# NOMERA Shift for game development

## Positioning

Shift helps developers, artists, testers and integrators coordinate long builds and share verifiable results across sessions.

The first audience is solo game developers and small independent studios that want multiple AI sessions to contribute without a human having to dispatch every task, recover abandoned work or supervise every machine. A reusable, engine- and model-agnostic core remains useful outside games, but game-development workflows drive the product experience, documentation and adapter priorities.

## What makes game development different

A code change is not the end of a game-development task. The workflow can include assets, engine-native builds, deployment to real target hardware, ordinary gameplay, visual and performance evidence, and human creative approval. A successor must be able to resume the same operation and use its actual evidence instead of restarting blindly when an AI session disappears.

## Product pillars and roadmap candidates

These are direction and feature candidates, not claims about the current release, new deadlines, or a replacement for existing acceptance contracts.

| Area | Intended outcome |
| --- | --- |
| Persistent studio coordination | Role catalogue, criticality, task selection, activity/ownership evidence, safe reassignment and independent agent entry. Tasks and operations outlive an individual session. |
| Game Bible | Durable project-owned creative and technical decisions: story, characters, assets, visual references, design constraints and acceptance history. Keep project-specific information private. |
| Build and delivery | Engine-aware build/install/deployment adapters, version and manifest checks, compatible updates, safe handoff, rollback and repeatable evidence. |
| Scripted gameplay | Reusable game test scenarios with real observable effects, bounded waits, replay-safe continuation, screenshots and telemetry. Execute routine steps locally, without one model call per action. |
| Visual and performance QA | Candidate support for reproducible comparisons of lighting, materials, animation, scene appearance, FPS, memory and load times. Automated checks assist rather than replace required creative review. |
| Hardware test farm | Coordinate physical target machines across Windows, macOS and Linux, including constrained hardware, while respecting live operations, locks and project-defined access. |
| Provider independence and efficiency | Support compatible external AI clients via CLI/MCP and adapters without forcing one model vendor. Prefer bounded meaningful output, reusable state and deterministic local computation. Measure calls, output bytes and actual model tokens separately when available. [Usage & Efficiency specification](usage-telemetry-spec.md) defines the required accounting, attribution and acceptance. |

## Architecture and boundaries

- Keep shared scheduling/coordination, task state, operation receipts, process recovery and evidence contracts engine-independent; use adapters for engine-specific operations. Unreal, Unity, Godot and custom engines are target adapter directions, not a statement of current support.
- Keep game-specific paths, machines, identities, access, narrative, acceptance rules, assets and secrets in each project's profile or authorized project storage.
- Adopt working capabilities incrementally. Source tests, packaged/installed capability, real gameplay and human acceptance are distinct. Do not equate any one of them with the others.
- Configure permissions and scheduling explicitly for each project.
