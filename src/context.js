// Who the current request (or bot run) is acting for. Everything downstream
// (broker calls, saved settings, activity feed, phone alerts) reads this, so one
// server can run a separate bot for every person who signs in with Alpaca.
// No user (null) means the site owner, who uses the ALPACA_* keys from the env.
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();

export const runAs = (user, fn) => als.run(user, fn);
export const currentUser = () => als.getStore() || null;
