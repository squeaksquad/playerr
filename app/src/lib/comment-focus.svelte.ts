// A comment someone asked to see (a timeline marker was tapped). Every comment
// list on screen scrolls to it and highlights it; the full-screen player opens
// its comments first. `at` lets a list that mounts a moment later still answer.
export const commentFocus = $state<{ id: string | null; at: number }>({ id: null, at: 0 });

export function focusComment(id: string) {
  commentFocus.id = id;
  commentFocus.at = Date.now();
}

/** The request, if it's recent enough to act on. */
export function pendingFocus(): string | null {
  return commentFocus.id && Date.now() - commentFocus.at < 1500 ? commentFocus.id : null;
}
