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
let ReactDOMClient;
let Scheduler;
let act;
let assertLog;
let cache;
let startTransition;

let computeValue;
let nextValue;

describe('ReactDOMClientCache', () => {
  let container;

  beforeEach(() => {
    jest.resetModules();
    React = require('react');
    ReactDOMClient = require('react-dom/client');
    Scheduler = require('scheduler');
    const InternalTestUtils = require('internal-test-utils');
    act = InternalTestUtils.act;
    assertLog = InternalTestUtils.assertLog;
    cache = React.cache;
    startTransition = React.startTransition;

    container = document.createElement('div');
    document.body.appendChild(container);

    nextValue = 1;
    computeValue = cache(id => {
      const value = id + nextValue++;
      Scheduler.log('Compute ' + value);
      return value;
    });
  });

  afterEach(() => {
    document.body.removeChild(container);
  });

  // This test imports a second renderer. Because of how the renderers are
  // built, it only works when running tests using the actual build artifacts,
  // not the source files.
  // @gate !source && enableClientCache
  it('shares a call outside a render with the transition on every renderer', async () => {
    const ReactNoop = require('react-noop-renderer');
    function PlainValue({id}) {
      return computeValue(id);
    }
    const noopRoot = ReactNoop.createRoot(null);
    const domRoot = ReactDOMClient.createRoot(container);
    await act(() => {
      startTransition(() => {
        computeValue('A');
        noopRoot.render(<PlainValue id="A" />);
        domRoot.render(<PlainValue id="A" />);
      });
    });
    assertLog(['Compute A1']);
    expect(container.textContent).toBe('A1');
    expect(noopRoot).toMatchRenderedOutput('A1');
  });
});
