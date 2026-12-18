import { dependencyIds, knownDependencyIds } from './dependency-ids.mjs';
import { holdsResource } from './roles.mjs';
import { pending, terminal } from './inspection.mjs';

function append(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

// Iterative DFS. Keep just a witness for each back edge, not every path
// through a shared subgraph. Damaged graphs never get readiness counts.
function cycleWitnesses(edges, tick) {
  const active = new Set(), done = new Set(), cycles = new Map();
  for (const root of edges.keys()) {
    if (done.has(root)) continue;
    const stack = [{ id: root, index: 0 }];
    active.add(root);
    while (stack.length) {
      tick();
      const frame = stack.at(-1), children = edges.get(frame.id) ?? [];
      if (frame.index === children.length) {
        active.delete(frame.id);
        done.add(frame.id);
        stack.pop();
        continue;
      }
      const next = children[frame.index++];
      if (active.has(next)) cycles.set(frame.id, next);
      else if (!done.has(next)) {
        active.add(next);
        stack.push({ id: next, index: 0 });
      }
    }
  }
  return cycles;
}

// Only completed prerequisites satisfy M02. No inference from prose. Keep
// operational custody separate from prerequisites and from assignment advice.
export function dependencyGraph(view, input, tick) {
  const { tasks, byId, selected } = view;
  const roots = tasks.filter(t => selected(t) && (input.task || !terminal(t) || pending(t)));
  const queue = roots.map(t => t.id);
  const scope = new Set(queue);
  const parent = new Map(queue.map(id => [id, null]));
  const edges = new Map(), reverse = new Map(), missing = new Set();
  const resources = new Map(), custody = new Map(), waiting = new Map();
  for (const t of tasks) {
    if (!t.resource) continue;
    if (holdsResource(t, view.now)) append(resources, t.resource, t);
  }
  for (const id of queue) {
    tick();
    const t = byId.get(id);
    const ids = dependencyIds(t?.dependencies);
    if (!ids) missing.add(id);
    if (!t || terminal(t)) continue;
    // A damaged list invalidates readiness, but cannot erase known edges
    // or the independent resource relation of this task.
    const known = ids ?? knownDependencyIds(t.dependencies);
    const unmet = known.filter(key => byId.get(key)?.state !== 'completed');
    edges.set(id, unmet);
    for (const key of unmet) {
      append(reverse, key, id);
      if (input.task) scope.add(key);
      if (parent.has(key)) continue;
      parent.set(key, id);
      queue.push(key);
    }
    for (const occupant of resources.get(t.resource) ?? []) {
      if (occupant.id === id) continue;
      append(custody, occupant.id, id);
      append(waiting, id, occupant.id);
    }
  }
  const cycles = cycleWitnesses(edges, tick);
  const complete = !cycles.size && !missing.size;
  const rows = [];
  for (const id of new Set([...queue, ...custody.keys()])) {
    tick();
    const t = byId.get(id);
    const unmet = edges.get(id) ?? [];
    const reasons = [];
    if (missing.has(id)) reasons.push('unknown prerequisite');
    if (cycles.has(id)) reasons.push('cycle');
    if (t?.state === 'cancelled') reasons.push('cancelled');
    if (t?.state === 'awaiting_author') reasons.push('author decision');
    if (t?.blocker || t?.state === 'blocked') reasons.push('blocker');
    if (t?.run && (!terminal(t) || pending(t))) reasons.push(pending(t) ? t.run.state === 'running' ? 'running' : 'outcome unknown'
      : t.run.state === 'failed' ? 'operation failed' : 'result recorded');
    if (custody.has(id)) reasons.push('resource held');
    if (t?.state === 'waiting' && !t.run) reasons.push('waiting');
    // Pure intermediate nodes are represented by their causes. Each
    // actionable leaf is represented once, including separate parallel work.
    if (!reasons.length && (unmet.length || waiting.has(id) || terminal(t))) continue;
    if (!reasons.length) reasons.push('unfinished work');
    const seen = new Set([id]), upstream = [id];
    let affected = 0, relieved = 0, otherGates = 0;
    for (const key of upstream) {
      tick();
      for (const dependent of reverse.get(key) ?? []) {
        if (seen.has(dependent)) continue;
        seen.add(dependent);
        upstream.push(dependent);
        if (!scope.has(dependent)) continue;
        affected++;
        if (key === id && edges.get(dependent).length === 1) {
          relieved++;
          const child = byId.get(dependent);
          if (child.blocker || pending(child) || waiting.has(dependent) ||
              ['awaiting_author', 'blocked', 'waiting'].includes(child.state)) otherGates++;
        }
      }
    }
    rows.push({ id, task: t, reasons, unmet, affected: complete ? affected : null,
      relieved: complete ? relieved : null, otherGates: complete ? otherGates : null, waitsFor: waiting.get(id), holdsFor: custody.get(id),
      cycleTo: cycles.get(id), parents: reverse.get(id) ?? [] });
  }
  const path = id => {
    const route = [id];
    let key = parent.get(id) ?? custody.get(id)?.[0];
    const seen = new Set(route);
    while (key != null && !seen.has(key)) {
      seen.add(key);
      route.push(key);
      key = parent.get(key);
    }
    return route.reverse();
  };
  return { rows, path, complete, roots, scope, edges };
}
