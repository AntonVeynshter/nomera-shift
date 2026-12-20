---- MODULE Knowledge ----
EXTENDS Naturals, FiniteSets, TLC
CONSTANT Fault
VARIABLES done, proof, revoked, owner, cached, rows, generation, indexed
vars == <<done,proof,revoked,owner,cached,rows,generation,indexed>>
Init == /\ done=TRUE /\ proof=1 /\ revoked=FALSE /\ owner=FALSE /\ cached=FALSE
        /\ rows=0 /\ generation=1 /\ indexed=0
Eligible == done /\ proof=1 /\ ~revoked
Usable == cached /\ (Fault=1 \/ (indexed=generation /\ Eligible))
Selected == IF owner /\ Fault#2 THEN "owner" ELSE IF Usable THEN "solution" ELSE "hypothesis"
Reindex ==
  /\ cached'=Eligible /\ indexed'=generation
  /\ rows'=IF Fault=3 THEN rows+1 ELSE 1
  /\ UNCHANGED <<done,proof,revoked,owner,generation>>
Reopen ==
  /\ done /\ generation=1 /\ done'=FALSE /\ generation'=2
  /\ UNCHANGED <<proof,revoked,owner,cached,rows,indexed>>
Verify ==
  /\ ~done /\ done'=TRUE /\ UNCHANGED <<proof,revoked,owner,cached,rows,indexed,generation>>
Replace ==
  /\ proof=1 /\ proof' \in {0,2}
  /\ UNCHANGED <<done,revoked,owner,cached,rows,indexed,generation>>
Withdraw ==
  /\ ~revoked /\ revoked'=TRUE /\ UNCHANGED <<done,proof,owner,cached,rows,indexed,generation>>
Decide ==
  /\ ~owner /\ owner'=TRUE /\ UNCHANGED <<done,proof,revoked,cached,rows,indexed,generation>>
Next == Reindex \/ Reopen \/ Verify \/ Replace \/ Withdraw \/ Decide
Spec == Init /\ [][Next]_vars /\ WF_vars(Reindex)
Safe == /\ (Usable => done /\ proof=1 /\ ~revoked /\ generation=indexed)
        /\ (owner => Selected="owner") /\ rows<=1
Progress == <>([](cached=Eligible /\ generation=indexed))
====
