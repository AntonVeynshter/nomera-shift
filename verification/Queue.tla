---- MODULE Queue ----
EXTENDS Naturals, FiniteSets, TLC
CONSTANT Fault
VARIABLES mode, available, completed, diagnosis
vars == <<mode,available,completed,diagnosis>>
Jobs == 1..3
Needs(j) == CASE j=1 -> IF mode=2 THEN {2} ELSE {}
               [] j=2 -> {1}
               [] OTHER -> {}
Enabled == {j \in Jobs \ completed: Needs(j) \subseteq completed /\ j \in available}
Pick == IF Fault=1 /\ 1 \notin available THEN {}
        ELSE IF Fault=2 THEN available \ completed ELSE Enabled
Init == /\ mode \in 0..2 /\ completed={} /\ diagnosis={}
        /\ available=IF mode=1 THEN {2,3} ELSE Jobs
Run(j) ==
  /\ j \in Pick /\ completed'=completed \cup {j}
  /\ UNCHANGED <<mode,available,diagnosis>>
Diagnose ==
  /\ diagnosis={} /\ (\E i,j \in Jobs: i \in Needs(j) /\ j \in Needs(i))
  /\ diagnosis'={1,2} /\ UNCHANGED <<mode,available,completed>>
Idle == Pick={} /\ UNCHANGED vars
Next == (\E j \in Jobs: Run(j)) \/ Diagnose \/ Idle
Spec == Init /\ [][Next]_vars /\ WF_vars(Diagnose) /\ (\A j \in Jobs: WF_vars(Run(j)))
Safe == /\ \A j \in completed: Needs(j) \subseteq completed /\ j \in available
        /\ (diagnosis # {} => mode=2)
Progress == /\ <>(3 \in completed) /\ (mode=0 => <>(completed=Jobs))
            /\ (mode=2 => <>(diagnosis={1,2}))
====
