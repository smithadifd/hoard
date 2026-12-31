import { redirect } from 'next/navigation';
import { LayoutShell } from '@/components/layout/LayoutShell';
import { getSession } from '@/lib/auth-helpers';

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (!session?.user) redirect('/login');

  return (
    <LayoutShell user={{ name: session.user.name, email: session.user.email }}>
      {children}
    </LayoutShell>
  );
}
