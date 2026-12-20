---- MODULE Workers ----
EXTENDS Naturals, FiniteSets, TLC
CONSTANT Fault
VARIABLES phase, policy, attempts, effects, released, claim, cancelled, online
vars == <<phase,policy,attempts,effects,released,claim,cancelled,online>>
Init == /\ phase="queued" /\ policy=0 /\ attempts=0 /\ effects=0
        /\ released=FALSE /\ claim=0 /\ cancelled=FALSE /\ online=TRUE
Dispatch ==
  /\ online /\ phase="queued" /\ ~cancelled
  /\ claim'=1 /\ attempts'=attempts+1 /\ phase'="sent"
  /\ UNCHANGED <<policy,effects,released,cancelled,online>>
Answer ==
  /\ online /\ phase="sent" /\ ~cancelled /\ phase' \in {"ready","unknown","failed"}
  /\ UNCHANGED <<attempts,policy,effects,released,claim,cancelled,online>>
Publish ==
  /\ online /\ phase="ready" /\ effects'=effects+1 /\ phase'="applying"
  /\ UNCHANGED <<attempts,policy,released,claim,cancelled,online>>
Release ==
  /\ online /\ phase="applying" /\ ~released
  /\ released'=TRUE /\ claim'=0 /\ UNCHANGED <<phase,policy,attempts,effects,cancelled,online>>
Complete ==
  /\ online /\ phase="applying" /\ released /\ phase'="done"
  /\ UNCHANGED <<policy,attempts,effects,released,claim,cancelled,online>>
Reconfigure ==
  /\ policy=0 /\ policy'=1
  /\ phase'=IF phase="applying" /\ released THEN (IF Fault=1 THEN "failed" ELSE "done") ELSE phase
  /\ UNCHANGED <<attempts,effects,released,claim,cancelled,online>>
Cancel ==
  /\ ~cancelled /\ phase \in {"queued","sent","ready"} /\ cancelled'=TRUE
  /\ phase'=IF phase="sent" THEN "unknown" ELSE "cancelled"
  /\ UNCHANGED <<policy,attempts,effects,released,claim,online>>
Crash ==
  /\ online /\ online'=FALSE /\ UNCHANGED <<phase,policy,attempts,effects,released,claim,cancelled>>
Recover ==
  /\ ~online /\ online'=TRUE
  /\ phase'=CASE phase="sent" -> IF Fault=2 THEN "queued" ELSE "unknown"
              [] phase="applying" /\ released -> "done"
              [] OTHER -> phase
  /\ UNCHANGED <<policy,attempts,effects,released,claim,cancelled>>
Cleanup ==
  /\ online /\ claim=1 /\ phase \in {"cancelled","failed","unknown"} /\ Fault # 3
  /\ claim'=0 /\ UNCHANGED <<phase,policy,attempts,effects,released,cancelled,online>>
Next == Dispatch \/ Answer \/ Publish \/ Release \/ Complete \/ Reconfigure \/ Cancel \/ Crash \/ Recover \/ Cleanup
Spec == Init /\ [][Next]_vars /\ WF_vars(Recover) /\ SF_vars(Cleanup) /\ SF_vars(Complete)
             /\ SF_vars(Release) /\ SF_vars(Publish) /\ SF_vars(Answer) /\ SF_vars(Dispatch)
Safe == /\ attempts<=1 /\ effects<=1 /\ (released => phase \in {"applying","done"})
        /\ (phase="done" => released /\ effects=1) /\ (cancelled => effects=0)
Progress == /\ (released ~> (phase="done"))
            /\ <>(phase \in {"failed","unknown","cancelled","done"} /\ claim=0)
            /\ ((phase \in {"failed","unknown","cancelled"}) ~> (claim=0))
====
