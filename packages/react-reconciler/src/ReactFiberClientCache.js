/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 */

// The caches behind `cache()` on the client are transition-local storage (see
// ReactFiberTransitionLocalStorage). In a render, a call uses the storage its
// position sees. This file gives a call outside a render the event's storage.
// It's for deduping, not storage: a later event calls the function again.
//
// On a miss, any call also reads every storage some root has attached before
// calling the function, so roots share answers even though they render and
// commit separately.

import type {
  TransitionStorage,
  TransitionStorageScope,
} from './ReactInternalTypes';
import type {Lane, Lanes, LaneMap} from './ReactFiberLane';

import {enableClientCache} from 'shared/ReactFeatureFlags';
import ReactSharedInternals from 'shared/ReactSharedInternals';
import {NoLanes, createLaneMap, pickArbitraryLaneIndex} from './ReactFiberLane';
import {
  getEventTransitionStorage,
  getAttachedTransitionStorage,
} from './ReactFiberTransitionLocalStorage';
import {requestClientCacheLane} from './ReactFiberWorkLoop';

const noCaches: $ReadOnlyArray<TransitionStorage> = [];

// The scope a call outside a render uses, by lane, for the current event. Kept
// so a hit doesn't allocate.
const eventScopes: LaneMap<TransitionStorageScope | null> = createLaneMap(null);
let lanesWithEventScopes: Lanes = NoLanes;

// Outside a render, a call uses the event's storage for the lane an update
// scheduled right there would take.
function getClientCacheScopeOutsideRender(): TransitionStorageScope {
  const lane: Lane = requestClientCacheLane();
  const index = pickArbitraryLaneIndex(lane);
  let scope = eventScopes[index];
  if (scope === null) {
    scope = eventScopes[index] = {
      own: [getEventTransitionStorage(lane)],
      held: noCaches,
      attached: getAttachedTransitionStorage(),
    };
    lanesWithEventScopes |= lane;
  }
  return scope;
}

// Called when the root schedule is processed, at the end of an event.
export function endClientCacheEvent(): void {
  let remaining = lanesWithEventScopes;
  lanesWithEventScopes = NoLanes;
  while (remaining !== NoLanes) {
    const index = pickArbitraryLaneIndex(remaining);
    remaining &= ~(1 << index);
    eventScopes[index] = null;
  }
}

if (enableClientCache) {
  // Every client renderer adds its own caches. A call outside a render reads
  // and writes all of them.
  const prevGetScope = ReactSharedInternals.C;
  if (prevGetScope === null) {
    ReactSharedInternals.C = getClientCacheScopeOutsideRender;
  } else {
    // The combined scope of the last call, kept so a hit doesn't allocate.
    let lastMine: TransitionStorageScope | null = null;
    let lastTheirs: TransitionStorageScope | null = null;
    let lastScope: TransitionStorageScope | null = null;
    ReactSharedInternals.C =
      function getClientCacheScopeForEveryRenderer(): TransitionStorageScope {
        const mine = getClientCacheScopeOutsideRender();
        const theirs = prevGetScope();
        let scope = lastScope;
        if (scope === null || mine !== lastMine || theirs !== lastTheirs) {
          lastMine = mine;
          lastTheirs = theirs;
          scope = lastScope = {
            own: mine.own.concat(theirs.own),
            held: noCaches,
            attached: mine.attached.concat(theirs.attached),
          };
        }
        return scope;
      };
  }
}
