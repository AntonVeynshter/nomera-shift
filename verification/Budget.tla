---- MODULE Budget ----
EXTENDS Naturals, FiniteSets, TLC
CONSTANT Fault
Ops == {1,2}
VARIABLES planned, stage, charge, born, period, sends, records, evidence
vars == <<planned,stage,charge,born,period,sends,records,evidence>>
Init == /\ planned={} /\ stage=[i \in Ops |-> "new"] /\ charge={}
        /\ born=[i \in Ops |-> 0] /\ period=0 /\ sends=[i \in Ops |-> 0]
        /\ records=[i \in Ops |-> 0] /\ evidence={}
Committed == {i \in Ops: stage[i]="paid" /\ born[i]=period}
Pending == {i \in Ops: stage[i] \in {"sent","unknown"}}
Used == Cardinality(Committed \cup charge)
Plan(i) ==
  /\ stage[i]="new" /\ Used<1 /\ i \notin planned /\ planned'=planned \cup {i}
  /\ UNCHANGED <<stage,charge,born,period,sends,records,evidence>>
Reserve(i) ==
  /\ i \in planned /\ (Fault=1 \/ Used<1)
  /\ planned'=planned \ {i} /\ stage'=[stage EXCEPT ![i]="sent"]
  /\ charge'=charge \cup {i} /\ born'=[born EXCEPT ![i]=period]
  /\ sends'=[sends EXCEPT ![i]=@+1] /\ UNCHANGED <<period,records,evidence>>
Timeout(i) ==
  /\ stage[i]="sent" /\ stage'=[stage EXCEPT ![i]="unknown"]
  /\ charge'=IF Fault=2 THEN charge \ {i} ELSE charge
  /\ UNCHANGED <<planned,born,period,sends,records,evidence>>
Settle(i) ==
  /\ i \in Pending /\ stage' \in {[stage EXCEPT ![i]="paid"],[stage EXCEPT ![i]="declined"]}
  /\ evidence'=evidence \cup {i} /\ charge'=charge \ {i}
  /\ records'=[records EXCEPT ![i]=@+1] /\ UNCHANGED <<planned,born,period,sends>>
Retry(i) ==
  /\ stage[i] # "new"
  /\ sends'=IF Fault=3 /\ stage[i]="unknown" THEN [sends EXCEPT ![i]=@+1] ELSE sends
  /\ UNCHANGED <<planned,stage,charge,born,period,records,evidence>>
Rollover ==
  /\ period=0 /\ period'=1 /\ charge'=IF Fault=4 THEN {} ELSE charge
  /\ UNCHANGED <<planned,stage,born,sends,records,evidence>>
Next == Rollover \/ (\E i \in Ops: Plan(i) \/ Reserve(i) \/ Timeout(i) \/ Settle(i) \/ Retry(i))
Spec == Init /\ [][Next]_vars /\ (\A i \in Ops: WF_vars(Timeout(i)) /\ WF_vars(Reserve(i)))
Safe == /\ Used<=1 /\ Pending=charge
        /\ \A i \in Ops: /\ sends[i]<=1 /\ records[i]<=1
                          /\ (sends[i]=1 /\ i \notin charge => i \in evidence)
Progress == \A i \in Ops: (stage[i]="sent") ~> (stage[i] # "sent")
====
