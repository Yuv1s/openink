import type { Removed } from '@/lib/export'

const LEFT_OUT: Record<Removed, string> = {
  scripts: 'scripts',
  actions: 'buttons and links that run something or send data',
  xfa: 'an old kind of form (XFA) that most apps no longer show',
  media: 'media (video, sound or 3D)',
  files: 'attached files',
  signatures: 'earlier digital signatures (any change breaks them)',
  portfolio: 'the portfolio view that lists its files',
  notes: "notes or filled-in fields that would cover what you added, or that OpenInk can't draw",
  'covered-files': 'attached files whose icons were where you added something',
  request: 'its request for others to sign',
}

export const leavesOut = (what: readonly Removed[]) => `The copy leaves out ${new Intl.ListFormat('en').format(what.map((one) => LEFT_OUT[one]))}.`
