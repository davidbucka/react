/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 */

// Transition-local storage: storage that lasts as long as the work an event
// starts, urgent or a transition, and that every render and commit of that work
// sees. `cache()` on the client keeps its answers in it.
//
// The first update on a lane in an event creates the lane's storage for the
// event, and every root the event updates on that lane attaches the same
// storage. A render sees the storage its root has attached for the lanes it
// renders. A commit detaches the storage of the lanes its root no longer has
// pending; once no root has it, it's collected. A later event gets new storage.
//
// When two events land in one lane on a root, Fiber renders them as one unit
// of work. The root keeps both storages, and the render sees both, as it does
// for two lanes it renders together.

import type {
  FiberRoot,
  TransitionStorage,
  TransitionStorageScope,
} from './ReactInternalTypes';
import type {Lanes, LaneMap} from './ReactFiberLane';

import {NoLanes, createLaneMap, pickArbitraryLaneIndex} from './ReactFiberLane';

// The storage each lane has in the current event, made by its first update.
// Attached to every root the event updates on the lane.
const eventStorage: LaneMap<TransitionStorage | null> = createLaneMap(null);
let lanesWithEventStorage: Lanes = NoLanes;

// The root and lanes being rendered.
let renderRoot: FiberRoot | null = null;
let renderLanes: Lanes = NoLanes;
// The scope of the render. Made the first time it's needed.
let renderScope: TransitionStorageScope | null = null;

function getEventStorage(index: number): TransitionStorage {
  let storage = eventStorage[index];
  if (storage === null) {
    storage = eventStorage[index] = new WeakMap();
    lanesWithEventStorage |= 1 << index;
  }
  return storage;
}

function attachStorage(
  root: FiberRoot,
  index: number,
  storage: TransitionStorage,
): void {
  let slots = root.transitionStorage;
  if (slots === null) {
    slots = root.transitionStorage = createLaneMap(null);
  }
  const list = slots[index];
  if (list === null) {
    slots[index] = [storage];
    root.transitionStorageLanes |= 1 << index;
  } else if (list.indexOf(storage) === -1) {
    // Two events landed in one lane. The root keeps both storages.
    slots[index] = list.concat([storage]);
  }
}

// Called when a root is updated.
export function attachTransitionStorage(
  root: FiberRoot,
  updatedLanes: Lanes,
): void {
  let remaining = updatedLanes;
  while (remaining !== NoLanes) {
    const index = pickArbitraryLaneIndex(remaining);
    remaining &= ~(1 << index);
    attachStorage(root, index, getEventStorage(index));
  }
}

// The storage a root has attached for the lanes. A lane no update attached
// storage to, like a retry's, gets storage of the root's own.
function getLaneStorage(
  root: FiberRoot,
  lanes: Lanes,
): Array<TransitionStorage> {
  const storages: Array<TransitionStorage> = [];
  let remaining = lanes;
  while (remaining !== NoLanes) {
    const index = pickArbitraryLaneIndex(remaining);
    remaining &= ~(1 << index);
    let list =
      root.transitionStorage === null ? null : root.transitionStorage[index];
    if (list === null) {
      const storage: TransitionStorage = new WeakMap();
      attachStorage(root, index, storage);
      list = [storage];
    }
    for (let i = 0; i < list.length; i++) {
      if (storages.indexOf(list[i]) === -1) {
        storages.push(list[i]);
      }
    }
  }
  return storages;
}

// Called when the root schedule is processed, at the end of an event.
export function endTransitionStorageEvent(): void {
  let remaining = lanesWithEventStorage;
  lanesWithEventStorage = NoLanes;
  while (remaining !== NoLanes) {
    const index = pickArbitraryLaneIndex(remaining);
    remaining &= ~(1 << index);
    eventStorage[index] = null;
  }
}

// Called once a commit's layout effects have run. The root detaches the
// storage of the lanes it no longer has pending.
export function finishTransitionStorageCommit(root: FiberRoot): void {
  // Let go of the lane storage the last render looked up.
  renderScope = null;
  const slots = root.transitionStorage;
  if (slots === null) {
    return;
  }
  let detach = root.transitionStorageLanes & ~root.pendingLanes;
  root.transitionStorageLanes &= ~detach;
  while (detach !== NoLanes) {
    const index = pickArbitraryLaneIndex(detach);
    detach &= ~(1 << index);
    slots[index] = null;
  }
}

export function resetTransitionStorageForRender(
  root: FiberRoot,
  lanes: Lanes,
): void {
  renderRoot = root;
  renderLanes = lanes;
  renderScope = null;
}

// The storage the render sees.
export function getTransitionStorageScopeInRender(): TransitionStorageScope {
  let scope = renderScope;
  if (scope === null) {
    scope = renderScope = {
      own: getLaneStorage(renderRoot as any, renderLanes),
    };
  }
  return scope;
}
