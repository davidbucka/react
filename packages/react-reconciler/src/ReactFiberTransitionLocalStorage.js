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
//
// Some content also holds storage, so that a later render can finish what an
// earlier one started with the same storage. It's kept on the content's
// Offscreen instance, or a dehydrated boundary's state, and the render finds it
// on the stack: every boundary and Offscreen fiber pushes the content its
// children are in along with its Suspense handler.
//
// - A Suspense boundary that a commit first leaves showing its fallback is
//   handed the storage of its own position in that commit's render. It holds
//   it until its content commits. A retry continues the transition that left
//   the boundary waiting, so it has no storage of its own in the content.
// - A dehydrated Suspense or Activity boundary waits from the commit that
//   mounts it, and hydrating it continues that render. Its state holds the
//   storage of its position, until content mounted in its place commits.
// - Hidden Activity content gets storage the first time it's entered while
//   hidden, and gets nothing from around it. It holds the storage until a
//   commit shows the content.

import type {
  Fiber,
  FiberRoot,
  TransitionStorage,
  TransitionStorageScope,
} from './ReactInternalTypes';
import type {Lane, Lanes, LaneMap} from './ReactFiberLane';
import type {StackCursor} from './ReactFiberStack';
import type {OffscreenInstance} from './ReactFiberOffscreenComponent';
import type {SuspenseState} from './ReactFiberSuspenseComponent';
import type {ActivityState} from './ReactFiberActivityComponent';

import {
  NoLane,
  NoLanes,
  createLaneMap,
  pickArbitraryLaneIndex,
  removeLanesOfWaitingWork,
} from './ReactFiberLane';
import {peekEntangledActionLane} from './ReactFiberAsyncAction';
import {createCursor, push, pop} from './ReactFiberStack';
import {SuspenseComponent} from './ReactWorkTags';
import {ensureScheduleIsScheduled} from './ReactFiberRootScheduler';

const noStorage: $ReadOnlyArray<TransitionStorage> = [];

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

// The storage a render or a commit gives a position as its own: the storage of
// all its lanes, or, in content that waits, of only its updates' lanes. Each
// list is made the first time a position needs it. Hidden content has none.
type OwnStorage = {
  root: FiberRoot | null,
  lanes: Lanes,
  ofAllLanes: $ReadOnlyArray<TransitionStorage> | null,
  ofUpdateLanes: $ReadOnlyArray<TransitionStorage> | null,
};

const renderOwnStorage: OwnStorage = {
  root: null,
  lanes: NoLanes,
  ofAllLanes: null,
  ofUpdateLanes: null,
};
// The lanes of the commit that hasn't finished its layout phase are kept: a
// view transition can run the mutation phase, where boundaries are handed
// storage, in a later task than the one that marked the lanes finished. Only
// one commit is open at a time.
const commitOwnStorage: OwnStorage = {
  root: null,
  lanes: NoLanes,
  ofAllLanes: null,
  ofUpdateLanes: null,
};

// The scope of the render outside any content that holds storage.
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

function resetOwnStorage(
  own: OwnStorage,
  root: FiberRoot | null,
  lanes: Lanes,
): void {
  own.root = root;
  own.lanes = lanes;
  own.ofAllLanes = null;
  own.ofUpdateLanes = null;
}

function getOwnStorage(
  own: OwnStorage,
  content: StorageContent | null,
): $ReadOnlyArray<TransitionStorage> {
  if (content !== null) {
    if (content.inHiddenContent) {
      return noStorage;
    }
    if (content.inWaitingContent) {
      let storages = own.ofUpdateLanes;
      if (storages === null) {
        const lanes = removeLanesOfWaitingWork(own.lanes);
        storages = own.ofUpdateLanes =
          lanes === own.lanes
            ? getOwnStorage(own, null)
            : getLaneStorage(own.root as any, lanes);
      }
      return storages;
    }
  }
  let storages = own.ofAllLanes;
  if (storages === null) {
    storages = own.ofAllLanes = getLaneStorage(own.root as any, own.lanes);
  }
  return storages;
}

// The storage of a position, which a boundary is handed when it starts to
// wait. The lanes' storage is made here if nothing has made it, so every
// waiting boundary has some.
function getStorageOfPosition(
  own: OwnStorage,
  content: StorageContent | null,
): $ReadOnlyArray<TransitionStorage> {
  const storages = getOwnStorage(own, content);
  return content !== null ? addStorage(storages, content.held) : storages;
}

function addStorage(
  list: $ReadOnlyArray<TransitionStorage>,
  storages: $ReadOnlyArray<TransitionStorage>,
): $ReadOnlyArray<TransitionStorage> {
  let result = list;
  for (let i = 0; i < storages.length; i++) {
    const storage = storages[i];
    if (result.indexOf(storage) === -1) {
      result = result.concat([storage]);
    }
  }
  return result;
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

// Called before a commit marks its lanes finished.
export function startTransitionStorageCommit(
  root: FiberRoot,
  lanes: Lanes,
): void {
  resetOwnStorage(commitOwnStorage, root, lanes);
}

// Called once a commit's layout effects have run. The root detaches the
// storage of the lanes it no longer has pending.
export function finishTransitionStorageCommit(root: FiberRoot): void {
  // Let go of the lane storage the last render and this commit looked up.
  resetOwnStorage(renderOwnStorage, null, NoLanes);
  resetOwnStorage(commitOwnStorage, null, NoLanes);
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

// Content that holds storage, as the cursor carries it through a render and
// the mutation phase tracks it through a commit. Each one is made where the
// content is entered and covers everything inside it.
type StorageContent = {
  // What's held around the position, nearest first, each storage once. Hidden
  // content gets nothing from around it.
  +held: $ReadOnlyArray<TransitionStorage>,
  // Whether the position is in content that waits.
  +inWaitingContent: boolean,
  // Whether the position is in hidden content.
  +inHiddenContent: boolean,
  // The scope of the position in a render. Made the first time it's needed.
  scope: TransitionStorageScope | null,
};

// Content that holds storage inside its parent: a boundary's content that
// waits, or hidden content that's being revealed. Each list of held storage
// has every storage once.
function createHoldingContent(
  storages: $ReadOnlyArray<TransitionStorage>,
  parent: StorageContent | null,
  waits: boolean,
): StorageContent {
  return {
    held: parent === null ? storages : addStorage(storages, parent.held),
    inWaitingContent: waits || (parent !== null && parent.inWaitingContent),
    inHiddenContent: parent !== null && parent.inHiddenContent,
    scope: null,
  };
}

function createHiddenContent(instance: OffscreenInstance): StorageContent {
  let storages = instance._transitionStorage;
  if (storages === null) {
    // Hidden content gets its storage the first time it's entered while
    // hidden, and holds it until a commit shows the content.
    storages = instance._transitionStorage = [new WeakMap()];
  }
  return {
    held: storages,
    inWaitingContent: false,
    inHiddenContent: true,
    scope: null,
  };
}

// The content a Suspense or Activity boundary's children are in. Only a
// dehydrated boundary holds storage itself, on its committed state: that of
// the render that mounted it, which hydrating it continues. A commit of content
// in its place replaces the state that holds it.
function getBoundaryContent(
  current: Fiber | null,
  parent: StorageContent | null,
): StorageContent | null {
  const state: SuspenseState | ActivityState | null =
    current !== null ? current.memoizedState : null;
  const heldStorage = state !== null ? state.transitionStorage : null;
  return heldStorage !== null
    ? createHoldingContent(heldStorage, parent, true)
    : parent;
}

// The content an Offscreen fiber's children are in.
function getOffscreenContent(
  offscreenFiber: Fiber,
  isHidden: boolean,
  parent: StorageContent | null,
): StorageContent | null {
  const instance: OffscreenInstance = offscreenFiber.stateNode;
  const storages = instance._transitionStorage;
  const boundary = offscreenFiber.return;
  if (boundary !== null && boundary.tag === SuspenseComponent) {
    // A Suspense boundary's content, which waits while the boundary holds
    // storage, whether or not it's hidden.
    return storages !== null
      ? createHoldingContent(storages, parent, true)
      : parent;
  }
  if (isHidden) {
    return createHiddenContent(instance);
  }
  // Hidden content that's being revealed holds its storage until a commit
  // shows it.
  return storages !== null
    ? createHoldingContent(storages, parent, false)
    : parent;
}

// In a render, the content the current position is in. Pushed along with the
// Suspense handler, and popped with it.
const storageContentCursor: StackCursor<StorageContent | null> =
  createCursor(null);

// Called by every Suspense handler push for a Suspense or Activity boundary.
export function pushBoundaryTransitionStorage(boundary: Fiber): void {
  push(
    storageContentCursor,
    getBoundaryContent(boundary.alternate, storageContentCursor.current),
    boundary,
  );
}

// Called by every Suspense handler push for an Offscreen fiber.
export function pushOffscreenTransitionStorage(
  offscreenFiber: Fiber,
  isHidden: boolean,
): void {
  push(
    storageContentCursor,
    getOffscreenContent(offscreenFiber, isHidden, storageContentCursor.current),
    offscreenFiber,
  );
}

// Called by every Suspense handler push for a LegacyHidden fiber. Its content
// uses the storage around it like any other: it may not hide anything, and
// nothing would let storage of its own go.
export function reuseTransitionStorageContentOnStack(fiber: Fiber): void {
  push(storageContentCursor, storageContentCursor.current, fiber);
}

export function popTransitionStorageContent(fiber: Fiber): void {
  pop(storageContentCursor, fiber);
}

export function resetTransitionStorageForRender(
  root: FiberRoot,
  lanes: Lanes,
): void {
  resetOwnStorage(renderOwnStorage, root, lanes);
  renderScope = null;
}

function getRenderScope(): TransitionStorageScope {
  let scope = renderScope;
  if (scope === null) {
    scope = renderScope = {
      own: getOwnStorage(renderOwnStorage, null),
      held: noStorage,
      attached: attachedStorageOfEachRenderer,
    };
  }
  return scope;
}

// The storage the current position in a render sees.
export function getTransitionStorageScopeInRender(): TransitionStorageScope {
  const content = storageContentCursor.current;
  if (content === null) {
    return getRenderScope();
  }
  let scope = content.scope;
  if (scope === null) {
    const own = getOwnStorage(renderOwnStorage, content);
    const held = [];
    for (let i = 0; i < content.held.length; i++) {
      const storage = content.held[i];
      if (own.indexOf(storage) === -1) {
        held.push(storage);
      }
    }
    scope = content.scope = {
      own,
      held,
      attached: attachedStorageOfEachRenderer,
    };
  }
  return scope;
}

// In the mutation phase, the content the commit is in. Set on entering a
// boundary or Offscreen fiber, and restored on leaving it.
let commitContent: StorageContent | null = null;

export function enterBoundaryTransitionStorageInCommit(
  current: Fiber | null,
): StorageContent | null {
  const prevContent = commitContent;
  commitContent = getBoundaryContent(current, prevContent);
  return prevContent;
}

export function enterOffscreenTransitionStorageInCommit(
  offscreenFiber: Fiber,
  isHidden: boolean,
): StorageContent | null {
  const prevContent = commitContent;
  commitContent = getOffscreenContent(offscreenFiber, isHidden, prevContent);
  return prevContent;
}

export function leaveTransitionStorageInCommit(
  prevContent: StorageContent | null,
): void {
  commitContent = prevContent;
}

// Called in the mutation phase, before the commit enters the boundary, when a
// Suspense boundary that showed its content, or is new, shows its fallback.
// It's handed the storage of its own position in the render being committed,
// and holds it until a commit shows its content again.
export function commitTransitionStorageOfWaitingBoundary(
  primaryChild: Fiber,
): void {
  const instance: OffscreenInstance = primaryChild.stateNode;
  if (instance._transitionStorage === null) {
    instance._transitionStorage = getStorageOfPosition(
      commitOwnStorage,
      commitContent,
    );
  }
}

// In a render, the storage a dehydrated boundary the render mounts holds: that
// of its position.
export function getTransitionStorageForDehydratedBoundary(): $ReadOnlyArray<TransitionStorage> {
  return getStorageOfPosition(renderOwnStorage, storageContentCursor.current);
}
