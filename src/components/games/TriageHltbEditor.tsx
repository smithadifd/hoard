'use client';

import { HltbEditor } from './HltbEditor';

interface TriageHltbEditorProps {
  gameId: number;
  hltbMain?: number;
  hltbMainExtra?: number;
  hltbCompletionist?: number;
  hltbManual?: boolean;
  onSaved: () => void;
  compact?: boolean;
}

export function TriageHltbEditor(props: TriageHltbEditorProps) {
  return <HltbEditor {...props} />;
}
