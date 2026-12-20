---- MODULE Assignment ----
EXTENDS Naturals, FiniteSets, TLC
CONSTANT Fault
VARIABLES leases, epoch, progress, saved, finished, effects, receipts, expired, wrong
vars == <<leases, epoch, progress, saved, finished, effects, receipts, expired, wrong>>
People == {1,2}
Init == /\ leases = {} /\ epoch = 0 /\ progress = 0 /\ saved = 0
        /\ finished = FALSE /\ effects = 0 /\ receipts = {} /\ expired=FALSE /\ wrong=FALSE
Acquire(p) ==
  /\ ~finished /\ epoch < 3 /\ (leases = {} \/ expired)
  /\ leases' = {<<p,epoch+1>>} /\ epoch' = epoch+1 /\ expired' = FALSE
  /\ UNCHANGED <<progress, saved, finished, effects, receipts, wrong>>
Transfer(p) ==
  /\ leases # {} /\ ~expired /\ epoch < 3 /\ ~finished
  /\ leases' = {<<p,epoch+1>>} /\ epoch' = epoch+1
  /\ UNCHANGED <<progress, saved, finished, effects, receipts, expired, wrong>>
Renew(p,n) ==
  /\ <<p,n>> \in leases /\ ~expired /\ ~finished /\ progress < 2
  /\ progress' = progress+1 /\ saved' = progress+1
  /\ wrong' = (n # epoch)
  /\ UNCHANGED <<leases,epoch,finished,effects,receipts,expired>>
Release ==
  /\ leases # {} /\ ~expired /\ ~finished
  /\ leases' = {} /\ saved' = IF Fault=1 THEN 0 ELSE saved
  /\ UNCHANGED <<progress,epoch,finished,effects,receipts,expired,wrong>>
Expire ==
  /\ ~expired /\ leases # {} /\ ~finished /\ expired' = TRUE
  /\ UNCHANGED <<leases,epoch,progress,saved,finished,effects,receipts,wrong>>
Recover(p,n) ==
  /\ leases # {} /\ ~finished /\ n <= epoch
  /\ (<<p,n>> \in leases \/ (Fault=2 /\ n < epoch))
  /\ wrong' = (<<p,n>> \notin leases) /\ leases' = {} /\ expired' = FALSE
  /\ UNCHANGED <<progress,epoch,saved,finished,effects,receipts>>
Finish(p,n) ==
  /\ ~finished /\ ~expired /\ leases # {} /\ (<<p,n>> \in leases \/ (Fault=4 /\ n < epoch))
  /\ wrong' = (n # epoch) /\ finished' = TRUE
  /\ effects' = effects+1 /\ receipts' = receipts \cup {n}
  /\ UNCHANGED <<progress,saved,leases,epoch,expired>>
Replay ==
  /\ receipts # {} /\ effects' = IF Fault=3 THEN effects+1 ELSE effects
  /\ UNCHANGED <<leases,epoch,progress,saved,finished,receipts,expired,wrong>>
Take == \E p \in People: Acquire(p)
Close == \E p \in People,n \in 1..3: Finish(p,n)
Next == Take \/ Close \/ (\E p \in People,n \in 1..3: Renew(p,n)) \/ Release \/ Expire \/ Replay
        \/ (\E p \in People: Transfer(p))
        \/ (\E p \in People,n \in 1..3: Recover(p,n))
        \/ (epoch=3 /\ (expired \/ leases={}) /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Take) /\ WF_vars(Close)
Safe == /\ Cardinality(leases) <= 1 /\ ~wrong /\ progress = saved
        /\ effects = Cardinality(receipts) /\ effects <= 1
        /\ \A pair \in leases: pair[2]=epoch
Progress == <>(finished \/ (epoch=3 /\ (expired \/ leases={})))
====
