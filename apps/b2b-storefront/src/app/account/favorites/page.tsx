import { verifySession } from '@/lib/session';
import { redirect } from 'next/navigation';
import { getMyFavoriteLists } from '@/app/actions/favorites';
import FavoritesClient from './FavoritesClient';

export const dynamic = 'force-dynamic';

export default async function AccountFavoritesPage() {
  const session = await verifySession();
  if (!session) {
    redirect('/login');
  }

  const res = await getMyFavoriteLists();

  return (
    <FavoritesClient
      initialLists={res.lists}
      loadError={res.success ? undefined : res.error}
    />
  );
}
