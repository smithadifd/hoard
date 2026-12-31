import type { AnchorHTMLAttributes } from 'react';

/** Test builds display destinations without allowing a browser to leave the app. */
export function ExternalAppLink(props: AnchorHTMLAttributes<HTMLAnchorElement>) {
  if (process.env.NEXT_PUBLIC_HOARD_TEST_MODE === 'true') {
    return <span aria-disabled="true" className={props.className}>{props.children}</span>;
  }
  return <a {...props} />;
}
