# Selected project-owner setup

## Configuration boundary

A task profile may contain `projectOwnerBootstrap` with exactly three fields: `ownerId`, `publicKey`, and `registrarActorId`. The owner and registrar are explicit canonical lowercase UUIDs. The key is canonical unpadded base64url of a 44-byte Ed25519 SPKI DER public key. This optional configuration belongs to the existing operator-controlled project installation. It must be provisioned through the project's authorized setup procedure; no ordinary CLI or MCP operand configures it.

The selected profile supplies `projectId`. A request cannot replace it or supply an alternative key, owner, registrar, or `verified` flag. UUIDs identify the intended owner and registrar; the authorized provisioning of their association and the signed proof of possession provide distinct parts of the trust boundary. This setting does not turn a declared actor UUID into a cryptographic login.

## Public adapter

`trustedProjectOwnerSetup(profile)` accepts one genuinely loaded task-profile snapshot and returns a frozen `{projectId, ownerId, publicKey, registrarActorId}`. It returns `null` when the setting is absent. It rejects a source-only profile, a copy or fabricated object, extra accessor arguments, and malformed explicit configuration. Capability composition cannot replace the captured disk-selected binding. A single prepared object cannot be rebound to another load.

The foundation captures configuration before `prepareProfile` and keeps that provenance in its existing private profile-context map. The composition facade forwards the accessor without loading Store or provider modules. Later file changes require a new profile load; an already loaded tuple stays unchanged. This is not an immediate revocation mechanism.

`taskStoreOptions(profile)` forwards a valid tuple through the existing `projectOwnerBootstrap` Store option. When setup is absent or malformed, it omits that option. Only the documented setup-validation error is converted to absence; unrelated errors are preserved. The explicit accessor remains available for configuration diagnostics. Legacy option shape is unchanged when no trusted tuple exists.

## Bootstrap and replay

The existing M03 route is `connection.updateRolePolicy({projectOwner:{action:'bootstrap'}}, {actor, requestId, expectedPolicyRevision, ownerProof}, {includeOutcome:true})`. The actual bound actor and selected project remain service context. The trusted Store option is supplied by installation composition, never by this request.

M12 only supplies the trusted tuple. It performs no proof, signature, time-window or registration authorization. M03 first checks the request against retained committed evidence. For a fresh bootstrap, its planner refuses an absent setup, checks the actual project and registrar against the trusted tuple, and invokes the existing project-owner verifier with the configured key and expected owner/request/policy revision. A key or boolean inside request data cannot replace the anchor. An existing active or revoked owner cannot be replaced by bootstrap.

Malformed optional setup must not prevent normal construction or historical replay inside an otherwise loadable profile. It instead leaves fresh bootstrap without an authorized anchor. Missing or invalid overall profile configuration still follows existing profile-loading errors.

## Effects and validation scope

Loading, discovery, initialization, the accessor and Store-option construction do not enroll an owner, generate a key, open task storage or write an owner record. Private keys are never part of configuration or adapter output. Live owner enrollment remains a separate explicitly authorized rollout after the combined capability is accepted and deployed.

The focused M12 tests use real temporary profiles, adversarial configuration/provenance cases and the actual pure M03 planner with signed bootstrap proofs. They do not claim a live enrollment, native writer run, end-to-end Store replay acceptance, or independent review. The existing combined Store/caller delivery remains responsible for those integration boundaries.
