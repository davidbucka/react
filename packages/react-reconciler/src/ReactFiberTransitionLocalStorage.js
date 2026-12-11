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
// event, or the event's first request for it outside a render if that comes
// earlier, and every root the event updates on that lane attaches the same
// storage. A render sees the storage its root has attached for the lanes it
// renders. A commit detaches the storage of the lanes its root no longer has
// pending; once no root has it, it's collected. A later event gets new storage.
//
// When two events land in one lane on a root, Fiber renders them as one unit
// of work. The root keeps both storages, and the render sees both, as it does
// for two lanes it renders together.
//
// An async action keeps one storage for the whole action.

import type {
  FiberRoot,
  TransitionStorage,
  TransitionStorageScope,
} from './ReactInternalTypes';
import type {Lane, Lanes, LaneMap} from './ReactFiberLane';

import {
  NoLane,
  NoLanes,
  createLaneMap,
  pickArbitraryLaneIndex,
} from './ReactFiberLane';
import {peekEntangledActionLane} from './ReactFiberAsyncAction';
import {ensureScheduleIsScheduled} from './ReactFiberRootScheduler';

// The roots that have storage attached. A commit that leaves a root with none
// removes it, so a finished root isn't kept.
const rootsWithStorage: Set<FiberRoot> = new Set();
// Every storage some root has attached, each once. Changed in place, so the
// scopes that hold it see every change.
const attachedStorage: Array<TransitionStorage> = [];
const attachedStorageOfEachRenderer: $ReadOnlyArray<
  $ReadOnlyArray<TransitionStorage>,
> = [attachedStorage];

// The storage each lane has in the current event, made by its first update or
// request outside a render. Attached to every root the event updates on the
// lane.
const eventStorage: LaneMap<TransitionStorage | null> = createLaneMap(null);
let lanesWithEventStorage: Lanes = NoLanes;
// The storage of the async action that's pending, kept for the whole action.
let actionStorage: TransitionStorage | null = null;
let actionLane: Lane = NoLane;

// The root and lanes being rendered.
let renderRoot: FiberRoot | null = null;
let renderLanes: Lanes = NoLanes;
// The scope of the render. Made the first time it's needed.
let renderScope: TransitionStorageScope | null = null;

function getEventStorage(index: number): TransitionStorage {
  let storage = eventStorage[index];
  if (storage === null) {
    if (lanesWithEventStorage === NoLanes) {
      // The end of the event lets go of the event's storage.
      ensureScheduleIsScheduled();
    }
    const lane = 1 << index;
    storage = eventStorage[index] =
      actionStorage !== null && lane === actionLane
        ? actionStorage
        : new WeakMap();
    lanesWithEventStorage |= lane;
  }
  return storage;
}

// The current event's storage for the lane, made if it's missing.
export function getEventTransitionStorage(lane: Lane): TransitionStorage {
  return getEventStorage(pickArbitraryLaneIndex(lane));
}

// Every storage some root has attached, one list for this renderer. The list
// is changed in place.
export function getAttachedTransitionStorage(): $ReadOnlyArray<
  $ReadOnlyArray<TransitionStorage>,
> {
  return attachedStorageOfEachRenderer;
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
  } else {
    return;
  }
  rootsWithStorage.add(root);
  if (attachedStorage.indexOf(storage) === -1) {
    attachedStorage.push(storage);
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

// Called after a root detaches storage. Storage another root still has stays.
function collectAttachedStorage(): void {
  attachedStorage.length = 0;
  rootsWithStorage.forEach(root => {
    const slots = root.transitionStorage;
    let remaining = root.transitionStorageLanes;
    if (slots === null || remaining === NoLanes) {
      rootsWithStorage.delete(root);
      return;
    }
    while (remaining !== NoLanes) {
      const index = pickArbitraryLaneIndex(remaining);
      remaining &= ~(1 << index);
      const list = slots[index];
      if (list !== null) {
        for (let i = 0; i < list.length; i++) {
          if (attachedStorage.indexOf(list[i]) === -1) {
            attachedStorage.push(list[i]);
          }
        }
      }
    }
  });
}

// Called when the root schedule is processed, at the end of an event.
export function endTransitionStorageEvent(): void {
  const entangledLane = peekEntangledActionLane();
  if (entangledLane === NoLane) {
    actionStorage = null;
    actionLane = NoLane;
  } else if (entangledLane !== actionLane) {
    // An action started in this event. Its storage is the one the event made
    // for its lane, if any.
    const index = pickArbitraryLaneIndex(entangledLane);
    const storage = eventStorage[index];
    actionStorage = storage !== null ? storage : new WeakMap();
    actionLane = entangledLane;
  }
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
  if (detach === NoLanes) {
    return;
  }
  root.transitionStorageLanes &= ~detach;
  while (detach !== NoLanes) {
    const index = pickArbitraryLaneIndex(detach);
    detach &= ~(1 << index);
    slots[index] = null;
  }
  collectAttachedStorage();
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
      attached: attachedStorageOfEachRenderer,
    };
  }
  return scope;
}
