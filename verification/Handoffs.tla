---- MODULE Handoffs ----
EXTENDS Naturals, FiniteSets, TLC
CONSTANT Fault
Recipients == 1..3
VARIABLES last, history, removed, visible, held, seen, work, duplicates, connected
vars == <<last, history, removed, visible, held, seen, work, duplicates, connected>>
Empty == [i \in Recipients |-> 0]
Init == /\ last=0 /\ history={} /\ removed={} /\ visible=Empty
        /\ held=Empty /\ seen=Empty /\ work=Empty /\ duplicates=0 /\ connected=TRUE
Send ==
  /\ connected /\ last < 2 /\ last \notin removed
  /\ last'=last+1 /\ history'=history \cup {last+1}
  /\ removed'=IF last=0 THEN removed ELSE removed \cup {last}
  /\ visible'=[i \in Recipients |-> IF Fault=1 /\ i=3 THEN 0 ELSE last+1]
  /\ work'=Empty /\ seen'=Empty
  /\ UNCHANGED <<held,duplicates,connected>>
Withdraw ==
  /\ connected /\ last>0 /\ last \notin removed
  /\ removed'=removed \cup {last} /\ visible'=Empty
  /\ UNCHANGED <<last,history,work,held,seen,duplicates,connected>>
Acknowledge(i) ==
  /\ connected /\ visible[i]>0 /\ seen[i]#held[i]+1
  /\ seen'=[seen EXCEPT ![i]=held[i]+1]
  /\ visible'=IF Fault=2 THEN Empty ELSE visible
  /\ UNCHANGED <<last,history,work,held,removed,duplicates,connected>>
Observe(i) ==
  /\ connected /\ visible[i]>0 /\ work[i]<3
  /\ work'=[work EXCEPT ![i]=@+1]
  /\ UNCHANGED <<last,history,held,seen,removed,duplicates,connected,visible>>
Transfer ==
  /\ connected /\ held[3]=0
  /\ held'=[held EXCEPT ![3]=1]
  /\ visible'=IF Fault=3 THEN [visible EXCEPT ![3]=0] ELSE visible
  /\ UNCHANGED <<last,history,work,seen,removed,duplicates,connected>>
Retry ==
  /\ connected /\ last>0
  /\ duplicates'=IF Fault=4 THEN 1 ELSE duplicates
  /\ UNCHANGED <<last,history,work,held,seen,removed,connected,visible>>
Restart ==
  /\ connected'= ~connected
  /\ UNCHANGED <<last,history,work,held,seen,removed,duplicates,visible>>
Next == Send \/ Withdraw \/ Transfer \/ Retry \/ Restart
        \/ (\E i \in Recipients: Acknowledge(i) \/ Observe(i))
Reconnect == ~connected /\ Restart
Spec == Init /\ [][Next]_vars /\ WF_vars(Reconnect)
Safe == /\ history=1..last /\ duplicates=0
        /\ \A i \in Recipients: seen[i]<=held[i]+1 /\ work[i] \in 0..3
        /\ \A i \in Recipients: {visible[i]} \ {0} = history \ removed
Progress == \A i \in Recipients: \A v \in 1..2:
  (v \in history \ removed) ~> ((connected /\ visible[i]=v) \/ v \in removed)
====
