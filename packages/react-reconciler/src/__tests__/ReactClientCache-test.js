/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @emails react-core
 */

'use strict';

let React;
let ReactNoop;
let Scheduler;
let act;
let assertLog;
let waitFor;
let cache;
let cacheSignal;
let use;
let useState;
let startTransition;
let Suspense;

let pendingTexts;
let fetchText;
let computeValue;
let nextValue;

describe('ReactClientCache', () => {
  beforeEach(() => {
    jest.resetModules();

    React = require('react');
    ReactNoop = require('react-noop-renderer');
    Scheduler = require('scheduler');
    const InternalTestUtils = require('internal-test-utils');
    act = InternalTestUtils.act;
    assertLog = InternalTestUtils.assertLog;
    waitFor = InternalTestUtils.waitFor;
    cache = React.cache;
    cacheSignal = React.cacheSignal;
    use = React.use;
    useState = React.useState;
    startTransition = React.startTransition;
    Suspense = React.Suspense;

    // An async source: every call that isn't deduped logs a fetch.
    pendingTexts = new Map();
    fetchText = cache(text => {
      Scheduler.log('Fetch ' + text);
      let resolve;
      const promise = new Promise(r => {
        resolve = r;
      });
      pendingTexts.set(text, () => resolve(text));
      return promise;
    });

    // A sync source: every call that isn't deduped returns a new value.
    nextValue = 1;
    computeValue = cache(id => {
      const value = id + nextValue++;
      Scheduler.log('Compute ' + value);
      return value;
    });
  });

  function resolveText(text) {
    const resolve = pendingTexts.get(text);
    pendingTexts.delete(text);
    resolve();
  }

  function AsyncText({text}) {
    const value = use(fetchText(text));
    Scheduler.log(value);
    return value;
  }

  function Value({id, label}) {
    const value = computeValue(id);
    Scheduler.log('Render ' + (label ? label + ' ' : '') + value);
    return value;
  }

  // Suspends on a promise that isn't cached.
  function Gate({promise}) {
    use(promise);
    return null;
  }

  // The computations logged since the last check. For tests where how Fiber
  // splits the work into renders and prerenders doesn't matter, only how
  // often the function was called.
  function takeComputes() {
    return Scheduler.unstable_clearLog().filter(entry =>
      entry.startsWith('Compute'),
    );
  }

  function createGate() {
    let open;
    const promise = new Promise(r => {
      open = r;
    });
    return {promise, open};
  }

  // @gate enableClientCache
  it('dedupes calls in one transition', async () => {
    const root = ReactNoop.createRoot();
    await act(() => {
      startTransition(() => {
        root.render(
          <>
            <AsyncText text="A" />
            <AsyncText text="A" />
          </>,
        );
      });
    });
    assertLog(['Fetch A']);

    await act(() => resolveText('A'));
    assertLog(['A', 'A']);
    expect(root).toMatchRenderedOutput('AA');
  });

  // @gate enableClientCache
  it('shares a call in a handler inside startTransition with the render that follows', async () => {
    let setId;
    function App() {
      const [id, _setId] = useState(null);
      setId = _setId;
      return id === null ? null : <Value id={id} />;
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<App />));
    assertLog([]);

    await act(() => {
      startTransition(() => {
        computeValue('B');
        setId('B');
      });
    });
    assertLog(['Compute B1', 'Render B1']);
    expect(root).toMatchRenderedOutput('B1');
  });

  it("doesn't share a call outside startTransition with the transition", async () => {
    let setId;
    function App() {
      const [id, _setId] = useState(null);
      setId = _setId;
      return id === null ? null : <Value id={id} />;
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<App />));

    await act(() => {
      computeValue('C');
      startTransition(() => {
        setId('C');
      });
    });
    assertLog(['Compute C1', 'Compute C2', 'Render C2']);
    expect(root).toMatchRenderedOutput('C2');
  });

  it('calls again in a later transition', async () => {
    const root = ReactNoop.createRoot();
    await act(() => {
      startTransition(() => {
        root.render(<Value key="first" id="A" />);
      });
    });
    assertLog(['Compute A1', 'Render A1']);

    await act(() => {
      startTransition(() => {
        root.render(<Value key="second" id="A" />);
      });
    });
    assertLog(['Compute A2', 'Render A2']);
    expect(root).toMatchRenderedOutput('A2');
  });

  // @gate enableClientCache
  it('reuses the answer of another transition that is still pending', async () => {
    // Two roots, so the transitions render separately. Lane numbers are shared
    // by the roots.
    const rootA = ReactNoop.createRoot();
    const rootB = ReactNoop.createRoot();

    await act(() => {
      startTransition(() => {
        rootA.render(<AsyncText text="A" />);
      });
    });
    assertLog(['Fetch A']);
    expect(rootA).toMatchRenderedOutput(null);

    // The first transition is still pending.
    await act(() => {
      startTransition(() => {
        rootB.render(<AsyncText text="A" />);
      });
    });
    assertLog([]);

    await act(() => resolveText('A'));
    assertLog(['A', 'A']);
    expect(rootA).toMatchRenderedOutput('A');
    expect(rootB).toMatchRenderedOutput('A');
  });

  // @gate enableClientCache
  it('shares one cache between async actions until they all finish', async () => {
    let finishFirstAction;
    await act(() => {
      startTransition(async () => {
        computeValue('A');
        await new Promise(resolve => {
          finishFirstAction = resolve;
        });
      });
    });
    assertLog(['Compute A1']);

    // Actions that run at once share a lane, and so a cache.
    await act(() => {
      startTransition(async () => {
        computeValue('A');
      });
    });
    assertLog([]);

    await act(() => finishFirstAction());
    await act(() => {
      startTransition(() => {
        computeValue('A');
      });
    });
    assertLog(['Compute A2']);
  });

  // @gate enableClientCache
  it("doesn't call again when an interrupted render starts over", async () => {
    let setUrgent;
    function Urgent() {
      const [value, _setValue] = useState(0);
      setUrgent = _setValue;
      Scheduler.log('Urgent ' + value);
      return null;
    }
    function Yield({id}) {
      Scheduler.log('Yield ' + id);
      return null;
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<Urgent />));
    assertLog(['Urgent 0']);

    await act(async () => {
      startTransition(() => {
        root.render(
          <>
            <Urgent />
            <Value id="A" />
            <Yield id={1} />
            <Yield id={2} />
          </>,
        );
      });
      await waitFor(['Urgent 0', 'Compute A1', 'Render A1', 'Yield 1']);

      // Interrupt. The transition starts over after this.
      ReactNoop.flushSync(() => setUrgent(1));
      assertLog(['Urgent 1']);
    });
    assertLog(['Urgent 1', 'Render A1', 'Yield 1', 'Yield 2']);
    expect(root).toMatchRenderedOutput('A1');
  });

  // @gate enableClientCache
  it('shares one cache between sync updates in one event, across their commits', async () => {
    const root = ReactNoop.createRoot();
    await act(() => {
      ReactNoop.flushSync(() => root.render(<Value key={1} id="A" />));
      ReactNoop.flushSync(() => root.render(<Value key={2} id="A" />));
    });
    assertLog(['Compute A1', 'Render A1', 'Render A1']);
    expect(root).toMatchRenderedOutput('A1');
  });

  // @gate enableClientCache
  it('shares one call between two roots that one transition updates', async () => {
    const rootA = ReactNoop.createRoot();
    const rootB = ReactNoop.createRoot();
    await act(() => {
      startTransition(() => {
        rootA.render(<Value id="X" />);
        rootB.render(<Value id="X" />);
      });
    });
    expect(takeComputes()).toEqual(['Compute X1']);
    expect(rootA).toMatchRenderedOutput('X1');
    expect(rootB).toMatchRenderedOutput('X1');
  });

  // @gate enableClientCache
  it('shares a call before an await with the update an action sets after it', async () => {
    let setId;
    function App() {
      const [id, _setId] = useState(null);
      setId = _setId;
      return id === null ? null : <Value id={id} />;
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<App />));

    let resume;
    await act(() => {
      startTransition(async () => {
        computeValue('A');
        await new Promise(resolve => {
          resume = resolve;
        });
        startTransition(() => setId('A'));
      });
    });
    assertLog(['Compute A1']);

    await act(() => resume());
    assertLog(['Render A1']);
    expect(root).toMatchRenderedOutput('A1');
  });

  // @gate enableClientCache
  it('throws if the function calls a hook', async () => {
    const withState = cache(id => {
      const [count] = useState(0);
      return id + count;
    });
    function Reader({id}) {
      return withState(id);
    }
    const root = ReactNoop.createRoot();
    await expect(act(() => root.render(<Reader id="A" />))).rejects.toThrow(
      'Hooks, including `use`, cannot be called inside a function wrapped in ' +
        '`cache` on the client.',
    );
  });

  // @gate enableClientCache
  it('throws if the function calls use', async () => {
    const Theme = React.createContext('light');
    const readTheme = cache(() => use(Theme));
    function Reader() {
      return readTheme();
    }
    const root = ReactNoop.createRoot();
    await expect(act(() => root.render(<Reader />))).rejects.toThrow(
      'Hooks, including `use`, cannot be called inside a function wrapped in ' +
        '`cache` on the client.',
    );
  });

  it('lets the caller call hooks after the function', async () => {
    const compute = cache(id => id + '!');
    function Reader({id}) {
      const value = compute(id);
      const [suffix] = useState('?');
      return value + suffix;
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<Reader id="A" />));
    expect(root).toMatchRenderedOutput('A!?');
  });

  it("doesn't cache a thrown promise", async () => {
    let resolved = false;
    let resolve;
    const promise = new Promise(r => {
      resolve = () => {
        resolved = true;
        r();
      };
    });
    const read = cache(() => {
      if (!resolved) {
        throw promise;
      }
      return 'done';
    });
    function Reader() {
      return read();
    }
    const root = ReactNoop.createRoot();
    await act(() =>
      root.render(
        <Suspense fallback="(Loading)">
          <Reader />
        </Suspense>,
      ),
    );
    expect(root).toMatchRenderedOutput('(Loading)');

    await act(() => resolve());
    expect(root).toMatchRenderedOutput('done');
  });

  it('calls again in a later urgent update', async () => {
    const root = ReactNoop.createRoot();
    await act(() => {
      ReactNoop.flushSync(() => root.render(<Value key={1} id="U" />));
    });
    assertLog(['Compute U1', 'Render U1']);
    await act(() => {
      ReactNoop.flushSync(() => root.render(<Value key={2} id="U" />));
    });
    assertLog(['Compute U2', 'Render U2']);
    expect(root).toMatchRenderedOutput('U2');
  });

  // @gate enableClientCache
  it('reuses the answer of an urgent update that is still pending on another root', async () => {
    const rootA = ReactNoop.createRoot();
    const rootB = ReactNoop.createRoot();
    // A default update that suspends with no boundary stays pending.
    await act(() =>
      rootA.render(
        <>
          <Value id="U" />
          <Gate promise={createGate().promise} />
        </>,
      ),
    );
    expect(takeComputes()).toEqual(['Compute U1']);

    await act(() => {
      ReactNoop.flushSync(() => rootB.render(<Value id="U" />));
    });
    assertLog(['Render U1']);
    expect(rootB).toMatchRenderedOutput('U1');
  });

  // Leaves a transition pending on `stuckRoot` with "X" computed, then goes once
  // around the transition lanes on another root, so the next transition lands
  // in the stuck one's lane.
  async function landNextTransitionInStuckLane(stuckRoot) {
    await act(() => {
      startTransition(() =>
        stuckRoot.render(
          <>
            <Value id="X" />
            <Gate promise={createGate().promise} />
          </>,
        ),
      );
    });
    expect(takeComputes()).toEqual(['Compute X1']);
    const other = ReactNoop.createRoot();
    for (let i = 0; i < 9; i++) {
      await act(() => {
        startTransition(() => other.render(i));
      });
    }
    Scheduler.unstable_clearLog();
  }

  // @gate enableClientCache
  it("reads the earlier event's cache when two events land in one lane, and lets go of both at the commit", async () => {
    const root = ReactNoop.createRoot();
    await landNextTransitionInStuckLane(root);
    await act(() => {
      startTransition(() => root.render(<Value id="X" />));
    });
    // The root renders both events together, with both caches.
    expect(takeComputes()).toEqual([]);

    await act(() => {
      startTransition(() => root.render(<Value key="again" id="X" />));
    });
    expect(takeComputes()).toEqual(['Compute X2']);
  });

  // @gate enableClientCache
  it('reads both caches when two events land in one lane on a root', async () => {
    const root = ReactNoop.createRoot();
    await landNextTransitionInStuckLane(root);

    await act(() => {
      startTransition(() => {
        computeValue('Y');
        root.render(
          <>
            <Value id="X" />
            <Value id="Y" />
          </>,
        );
      });
    });
    // "X" is the stuck transition's, "Y" the handler's.
    expect(takeComputes()).toEqual(['Compute Y2']);
    expect(root).toMatchRenderedOutput('X1Y2');
  });

  // @gate enableClientCache
  it("shares the earlier event's answer with a root only the later one updates, when that root renders first", async () => {
    const stuckRoot = ReactNoop.createRoot();
    const otherRoot = ReactNoop.createRoot();
    await landNextTransitionInStuckLane(stuckRoot);

    await act(() => {
      startTransition(() => {
        otherRoot.render(<Value id="X" label="other" />);
        stuckRoot.render(<Value id="X" label="stuck" />);
      });
    });
    // The other root has only the later event's cache, and a miss there reads
    // the stuck root's caches, as it does when the two events have different
    // lanes (see below).
    expect(Scheduler.unstable_clearLog()).toEqual([
      'Render other X1',
      'Render stuck X1',
    ]);
  });

  // @gate enableClientCache
  it("shares the earlier event's answer with a root only the later one updates, when the shared root renders first", async () => {
    const stuckRoot = ReactNoop.createRoot();
    const otherRoot = ReactNoop.createRoot();
    await landNextTransitionInStuckLane(stuckRoot);

    await act(() => {
      startTransition(() => {
        stuckRoot.render(<Value id="X" label="stuck" />);
        otherRoot.render(<Value id="X" label="other" />);
      });
    });
    // The stuck root's render writes the earlier event's answer into the later
    // event's cache too, and the other root reads it there.
    expect(Scheduler.unstable_clearLog()).toEqual([
      'Render stuck X1',
      'Render other X1',
    ]);
  });

  // @gate enableClientCache
  it("shares a pending transition's answer with a root only a later transition updates, when that root renders first", async () => {
    const stuckRoot = ReactNoop.createRoot();
    const otherRoot = ReactNoop.createRoot();
    await act(() => {
      startTransition(() =>
        stuckRoot.render(
          <>
            <Value id="X" />
            <Gate promise={createGate().promise} />
          </>,
        ),
      );
    });
    expect(takeComputes()).toEqual(['Compute X1']);
    await act(() => {
      startTransition(() => {
        otherRoot.render(<Value id="X" label="other" />);
        stuckRoot.render(<Value id="X" label="stuck" />);
      });
    });
    expect(Scheduler.unstable_clearLog()).toEqual([
      'Render other X1',
      'Render stuck X1',
    ]);
  });

  // @gate enableClientCache
  it('lets go of a transition lane that a cached call claimed with no update', async () => {
    const stuck = createGate();
    let setLabel;
    function App({isStuck}) {
      const [label, _setLabel] = useState('start');
      setLabel = _setLabel;
      return (
        <>
          {isStuck ? <Value id="S" /> : null}
          {isStuck ? <Gate promise={stuck.promise} /> : null}
          {label}
        </>
      );
    }
    const rootA = ReactNoop.createRoot();
    const rootB = ReactNoop.createRoot();
    await act(() => rootA.render(<App isStuck={false} />));

    // A transition that suspends with no boundary keeps its lane, and its
    // cache, pending.
    await act(() => {
      startTransition(() => rootA.render(<App isStuck={true} />));
    });
    expect(takeComputes()).toEqual(['Compute S1']);
    expect(rootA).toMatchRenderedOutput('start');

    // Go once around the transition lanes, so the next one is the stuck one's.
    for (let i = 0; i < 9; i++) {
      await act(() => {
        startTransition(() => rootB.render(i));
      });
    }
    Scheduler.unstable_clearLog();

    // A cached call with no update claims the stuck lane for this event.
    await act(() => {
      startTransition(() => {
        computeValue('S');
      });
    });
    expect(takeComputes()).toEqual([]);

    // The next event's transition gets a lane of its own, so the stuck one
    // doesn't hold it up.
    await act(() => {
      startTransition(() => setLabel('next'));
    });
    Scheduler.unstable_clearLog();
    expect(rootA).toMatchRenderedOutput('next');
  });

  // @gate enableClientCache
  it('keeps what a handler called for the update it sets after a sync commit', async () => {
    let setId;
    function App() {
      const [id, _setId] = useState(null);
      setId = _setId;
      return id === null ? null : <Value id={id} />;
    }
    const root = ReactNoop.createRoot();
    const other = ReactNoop.createRoot();
    await act(() => root.render(<App />));

    await act(() => {
      startTransition(() => {
        computeValue('B');
        ReactNoop.flushSync(() => other.render('other'));
        setId('B');
      });
    });
    assertLog(['Compute B1', 'Render B1']);
    expect(root).toMatchRenderedOutput('B1');
  });

  // @gate enableClientCache
  it('caches a thrown error for the transition', async () => {
    let calls = 0;
    const throws = cache(id => {
      calls++;
      throw new Error('Oops ' + id);
    });
    const errors = [];
    function Thrower({id}) {
      try {
        throws(id);
      } catch (error) {
        errors.push(error);
      }
      return null;
    }
    const root = ReactNoop.createRoot();
    await act(() => {
      startTransition(() => {
        root.render(
          <>
            <Thrower id={1} />
            <Thrower id={1} />
            <Thrower id={2} />
          </>,
        );
      });
    });
    expect(calls).toBe(2);
    expect(errors.length).toBe(3);
    expect(errors[0]).toBe(errors[1]);
    expect(errors[2]).not.toBe(errors[0]);
  });

  it('cacheSignal() returns null', async () => {
    let signalInRender;
    let signalInCachedFunction;
    const read = cache(() => {
      signalInCachedFunction = cacheSignal();
      return null;
    });
    function Component() {
      signalInRender = cacheSignal();
      return read();
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<Component />));
    expect(signalInRender).toBe(null);
    expect(signalInCachedFunction).toBe(null);
    expect(cacheSignal()).toBe(null);
    let signalInHandler;
    startTransition(() => {
      signalInHandler = cacheSignal();
    });
    expect(signalInHandler).toBe(null);
  });

  // @gate !enableClientCache
  it('calls the function every time when disabled', async () => {
    const root = ReactNoop.createRoot();
    await act(() => {
      startTransition(() => {
        root.render(
          <>
            <Value id="A" />
            <Value id="A" />
          </>,
        );
      });
    });
    assertLog(['Compute A1', 'Render A1', 'Compute A2', 'Render A2']);
  });
});
