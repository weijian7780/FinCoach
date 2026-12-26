/** Opens one of the bottom tabs after a finished task, with no old screens left underneath.
 * `router.replace` from a full-screen page put another copy of all five tabs on top of the
 * first one, so every save added a copy and Back walked through the old ones. */
export function showTab(
  navigation: { reset(state: never): void },
  screen: 'transactions' | 'coach',
  params?: Record<string, string>,
) {
  navigation.reset({ index: 0, routes: [{ name: '(app)', params: { screen, params } }] } as never);
}
