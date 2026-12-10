/**
 * Copyright (c) Meta Platforms, Inc. and its affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 */

import {enableFlightLedgers} from 'shared/ReactFeatureFlags';

import ReactSharedInternals from 'shared/ReactSharedInternals';

import type {
  CacheNode,
  UnterminatedCacheNode,
  TerminatedCacheNode,
  ErroredCacheNode,
} from './ReactCacheNode';

import {
  UNTERMINATED,
  TERMINATED,
  ERRORED,
  createCacheNode,
  getChildCacheNode,
} from './ReactCacheNode';

function createCacheRoot<T>(): WeakMap<Function | Object, CacheNode<T>> {
  return new WeakMap();
}

export function cache<A: Iterable<mixed>, T>(fn: (...A) => T): (...A) => T {
  return function () {
    const dispatcher = ReactSharedInternals.A;
    if (!dispatcher) {
      // If there is no dispatcher, then we treat this as not being cached.
      // $FlowFixMe[incompatible-type]: We don't want to use rest arguments since we transpile the code.
      return fn.apply(null, arguments);
    }
    const fnMap: WeakMap<any, CacheNode<T>> = dispatcher.getCacheForType(
      createCacheRoot,
    );
    const fnNode = fnMap.get(fn);
    let cacheNode: CacheNode<T>;
    if (fnNode === undefined) {
      cacheNode = createCacheNode();
      fnMap.set(fn, cacheNode);
    } else {
      cacheNode = fnNode;
    }
    for (let i = 0, l = arguments.length; i < l; i++) {
      cacheNode = getChildCacheNode(cacheNode, arguments[i]);
    }
    if (cacheNode.s === TERMINATED) {
      // Reusing the cached value also reuses the ledger writes that produced it.
      if (
        enableFlightLedgers &&
        dispatcher.units !== null &&
        cacheNode.u !== null
      ) {
        dispatcher.units.hit(cacheNode.u);
      }
      return cacheNode.v;
    }
    if (cacheNode.s === ERRORED) {
      if (
        enableFlightLedgers &&
        dispatcher.units !== null &&
        cacheNode.u !== null
      ) {
        dispatcher.units.hit(cacheNode.u);
      }
      throw cacheNode.v;
    }
    const units = enableFlightLedgers ? dispatcher.units : null;
    try {
      let result: T;
      if (units !== null) {
        // Passing `arguments` to the hooks can force V8 to allocate it on cache
        // hits too. Copy it here so that allocation stays on the miss path.
        const args = [];
        for (let i = 0, l = arguments.length; i < l; i++) {
          args[i] = arguments[i];
        }
        // $FlowFixMe[incompatible-type]: We don't want to use rest arguments since we transpile the code.
        result = units.miss(cacheNode, fn, args);
      } else {
        // $FlowFixMe[incompatible-type]: We don't want to use rest arguments since we transpile the code.
        result = fn.apply(null, arguments);
      }
      const terminatedNode: TerminatedCacheNode<T> = cacheNode as any;
      terminatedNode.s = TERMINATED;
      terminatedNode.v = result;
      return result;
    } catch (error) {
      // We store the first error that's thrown and rethrow it.
      const erroredNode: ErroredCacheNode<T> = cacheNode as any;
      erroredNode.s = ERRORED;
      const getThrownThenable = dispatcher.getThrownThenable;
      const thenable =
        getThrownThenable !== undefined ? getThrownThenable(error) : null;
      if (thenable === null) {
        erroredNode.v = error;
      } else {
        // A suspension is stored as the thenable it waits on, which a later
        // call throws to wait on it too. It's only true until the thenable
        // settles. Then the next call runs the function again.
        erroredNode.v = thenable;
        const expire = () => {
          if (erroredNode.v === thenable) {
            const unterminatedNode: UnterminatedCacheNode<T> = cacheNode as any;
            unterminatedNode.s = UNTERMINATED;
            unterminatedNode.v = undefined;
          }
        };
        thenable.then(expire, expire);
      }
      throw error;
    }
  };
}

export function cacheSignal(): null | AbortSignal {
  const dispatcher = ReactSharedInternals.A;
  if (!dispatcher) {
    // If there is no dispatcher, then we treat this as not having an AbortSignal
    // since in the same context, a cached function will be allowed to be called
    // but it won't be cached. So it's neither an infinite AbortSignal nor an
    // already resolved one.
    return null;
  }
  return dispatcher.cacheSignal();
}
