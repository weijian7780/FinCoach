import { createContext } from 'react';

/** True while the account access page covers the app's screens. They stay open below it, but nobody
 * may read them, so they have to take away what they show above it, such as a dialog. */
export const AccountCovered = createContext(false);
