import { dirname } from 'node:path';
import { readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { deserialize, serialize } from 'node:v8';

export function openStore(stateFile, initial) {
  let state;
  if (stateFile) {
    try {
      state = deserialize(readFileSync(stateFile));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      state = structuredClone(initial);
    }
  } else {
    state = structuredClone(initial);
  }

  const read = () => structuredClone(state);

  function update(mutator) {
    if (typeof mutator !== 'function') throw new TypeError('Expected a store update function');
    const draft = structuredClone(state);
    const result = mutator(draft);
    if (stateFile) {
      mkdirSync(dirname(stateFile), { recursive: true });
      const snapshot = serialize(draft);
      const temporary = `${stateFile}.${process.pid}.tmp`;
      writeFileSync(temporary, snapshot);
      renameSync(temporary, stateFile);
    }
    state = draft;
    return structuredClone(result);
  }

  return { read, update };
}
