"use client";

import React, { useEffect, useState, type FormEvent } from "react";
import {
  addSource, createEmptyState, createGroup, deleteGroup, localGroupsStorageKey,
  MAX_GROUP_NAME_LENGTH, removeMember, renameGroup, type LocalGroupsState,
  type LocalWalletGroup,
} from "@wcore/shared";
import {
  localGroupsExploreHref, readLocalGroups, writeLocalGroups,
  type GroupsStorage, type LocalGroupsSnapshot,
} from "../lib/local-wallet-groups-storage";
import { useOptionalPreferences } from "./PreferencesProvider";

const FR: Record<string, string> = {
  "No saved groups yet. Changes stay local to this browser.": "Aucun groupe enregistré. Les changements restent dans ce navigateur.",
  "Saved in this browser only. No account sync or ownership verification.": "Enregistré dans ce navigateur seulement. Aucune synchronisation de compte ni vérification de propriété.",
  "Memory only — browser storage is unavailable or full. Changes are not saved and will be lost on reload.": "En mémoire seulement : le stockage du navigateur est indisponible ou plein. Les changements ne sont pas enregistrés et seront perdus au rechargement.",
  "Stored data is invalid, too large or from a newer version. It has not been overwritten. Edits are memory only and not saved.": "Les données enregistrées sont invalides, trop grosses ou d'une version plus récente. Elles n'ont pas été écrasées. Les modifications restent en mémoire et ne sont pas enregistrées.",
  "Storage conflict — another tab changed these groups. Your edits are memory only, not saved. Writes are paused to avoid replacing that tab’s data.": "Conflit de stockage : un autre onglet a modifié ces groupes. Vos modifications restent en mémoire, sans être enregistrées. L'écriture est suspendue pour ne pas remplacer les données de cet onglet.",
  "addresses": "adresses",
  "Rename": "Renommer",
  "Delete group": "Supprimer le groupe",
  "Remove": "Retirer",
  "Public wallet address": "Adresse publique du portefeuille",
  "Add address": "Ajouter l'adresse",
  "Change refused. Check the name or public address and group limits (50 groups, 100 addresses per group, 500 sources total). Nothing was saved.": "Modification refusée. Vérifiez le nom ou l'adresse publique et les limites (50 groupes, 100 adresses par groupe, 500 sources au total). Rien n'a été enregistré.",
  "My Groups": "Mes groupes",
  "Local to this browser. Group names never enter the scan URL. Public addresses only; no signatures. Selecting groups does not scan.": "Propre à ce navigateur. Les noms de groupe n'entrent jamais dans l'adresse du scan. Adresses publiques seulement, aucune signature. Sélectionner un groupe ne lance pas de scan.",
  "Loading local groups…": "Chargement des groupes…",
  "New group name": "Nom du nouveau groupe",
  "Group name": "Nom du groupe",
  "Create group": "Créer le groupe",
  "Explore group": "Explorer le groupe",
  "Discard memory edits and reload saved groups": "Abandonner les modifications en mémoire et recharger les groupes enregistrés",
  "Select a chain and a non-empty public-wallet group. CEX sources and case-distinct addresses that the existing scanner could merge cannot be explored together.": "Choisissez une chaîne et un groupe non vide de portefeuilles publics. Les sources CEX et les adresses qui ne diffèrent que par la casse, que le scanner pourrait fusionner, ne s'explorent pas ensemble.",
  "Explore opens the existing scanner using only selected group addresses and current chains. Names stay local. Removing an address only removes its group membership; deleting a group does not delete sources or scan results.": "« Explorer » ouvre le scanner avec seulement les adresses des groupes choisis et les chaînes actuelles. Les noms restent locaux. Retirer une adresse la sort seulement du groupe ; supprimer un groupe ne supprime ni les sources ni les résultats de scan."
};
/** Texte dans la langue choisie : l'anglais est le texte d'origine, le francais vient de FR. */
function useText(): (en: string) => string {
  const lang = useOptionalPreferences()?.language ?? "en";
  return (en) => (lang === "fr" ? FR[en] ?? en : en);
}

function browserStorage(): GroupsStorage | null {
  try { return window.localStorage; } catch { return null; }
}
const inputClass = "min-w-0 rounded-lg border border-border bg-bg px-3 py-2 text-sm text-fg focus-visible:outline-accent";
const buttonClass = "rounded-lg border border-border px-3 py-2 text-xs hover:border-accent focus-visible:outline-accent disabled:opacity-50";
const statusText: Record<LocalGroupsSnapshot["status"], string> = {
  empty: "No saved groups yet. Changes stay local to this browser.",
  saved: "Saved in this browser only. No account sync or ownership verification.",
  memory: "Memory only — browser storage is unavailable or full. Changes are not saved and will be lost on reload.",
  blocked: "Stored data is invalid, too large or from a newer version. It has not been overwritten. Edits are memory only and not saved.",
  conflict: "Storage conflict — another tab changed these groups. Your edits are memory only, not saved. Writes are paused to avoid replacing that tab’s data.",
};

function GroupEditor({ group, state, selected, onSelect, onChange }: {
  group: LocalWalletGroup; state: LocalGroupsState; selected: boolean;
  onSelect: () => void; onChange: (change: (state: LocalGroupsState) => LocalGroupsState) => boolean;
}) {
  const tr = useText();
  const [name, setName] = useState(group.name);
  const [address, setAddress] = useState("");
  useEffect(() => setName(group.name), [group.name]);
  function add(event: FormEvent) {
    event.preventDefault();
    if (onChange((current) => addSource(current, { groupId: group.id, oid: crypto.randomUUID(), address, sourceType: "WALLET" }))) setAddress("");
  }
  return <li className="space-y-3 rounded-xl border border-border p-3">
    <label className="flex items-center gap-2 text-sm font-medium">
      <input type="checkbox" checked={selected} onChange={onSelect} />
      <span className="break-all">{group.name}</span>
      <span className="text-xs text-muted">{group.memberIds.length} {tr("addresses")}</span>
    </label>
    <form className="flex flex-wrap gap-2" onSubmit={(event) => {
      event.preventDefault(); onChange((current) => renameGroup(current, group.id, name));
    }}>
      <input aria-label={`Name for ${group.name}`} value={name} maxLength={MAX_GROUP_NAME_LENGTH} onChange={(event) => setName(event.target.value)} className={inputClass} required />
      <button type="submit" className={buttonClass}>{tr("Rename")}</button>
      <button type="button" className={buttonClass} onClick={() => onChange((current) => deleteGroup(current, group.id))}>{tr("Delete group")}</button>
    </form>
    <ul className="space-y-2">
      {group.memberIds.map((id) => {
        const source = state.sources.find((item) => item.id === id);
        if (!source) return null;
        return <li key={id} className="flex items-center gap-2 text-xs">
          <span className="min-w-0 flex-1 break-all font-mono">{source.displayAddress} <span className="text-muted">{source.vm} · {source.sourceType}</span></span>
          <button type="button" className={buttonClass} aria-label={`Remove ${source.displayAddress} from ${group.name}`} onClick={() => onChange((current) => removeMember(current, group.id, id))}>{tr("Remove")}</button>
        </li>;
      })}
    </ul>
    <form className="flex flex-wrap gap-2" onSubmit={add}>
      <input aria-label={`Public address for ${group.name}`} value={address} onChange={(event) => setAddress(event.target.value)} placeholder={tr("Public wallet address")} className={`${inputClass} flex-1`} autoComplete="off" spellCheck={false} required />
      <button type="submit" className={buttonClass}>{tr("Add address")}</button>
    </form>
  </li>;
}

export function MyGroups({ chains, onExplore }: { chains: readonly string[]; onExplore: (href: string) => void }) {
  const tr = useText();
  const [snapshot, setSnapshot] = useState<LocalGroupsSnapshot>({ state: createEmptyState(), raw: null, status: "empty", saved: false });
  const [ready, setReady] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setSnapshot(readLocalGroups(browserStorage())); setReady(true);
    const changed = (event: StorageEvent) => {
      if (event.key !== localGroupsStorageKey() && event.key !== null) return;
      setSnapshot((previous) => ({ ...previous, saved: false, status: previous.status === "blocked" ? "blocked" : "conflict" }));
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, []);

  function change(update: (state: LocalGroupsState) => LocalGroupsState): boolean {
    try {
      const next = writeLocalGroups(browserStorage(), snapshot, update(snapshot.state));
      setSnapshot(next);
      setSelected((previous) => previous.filter((id) => next.state.groups.some((group) => group.id === id)));
      setError(null);
      return true;
    } catch {
      setError(tr("Change refused. Check the name or public address and group limits (50 groups, 100 addresses per group, 500 sources total). Nothing was saved."));
      return false;
    }
  }
  const href = localGroupsExploreHref(snapshot.state, selected, chains);
  return <section aria-label={tr("My Groups")} className="mt-6 space-y-4 rounded-2xl border border-border bg-card p-6">
    <div><h2 className="text-base font-semibold">{tr("My Groups")}</h2>
      <p className="mt-1 text-xs text-muted">{tr("Local to this browser. Group names never enter the scan URL. Public addresses only; no signatures. Selecting groups does not scan.")}</p></div>
    <p role="status" aria-live="polite" className="text-xs text-muted">{ready ? tr(statusText[snapshot.status]) : tr("Loading local groups…")}</p>
    {error ? <p role="alert" className="text-sm text-red-400">{error}</p> : null}
    <form className="flex flex-wrap gap-2" onSubmit={(event) => {
      event.preventDefault();
      if (change((current) => createGroup(current, { id: crypto.randomUUID(), name }))) setName("");
    }}>
      <input aria-label={tr("New group name")} value={name} onChange={(event) => setName(event.target.value)} maxLength={MAX_GROUP_NAME_LENGTH} required className={inputClass} placeholder={tr("Group name")} />
      <button type="submit" disabled={!ready} className={buttonClass}>{tr("Create group")}</button>
    </form>
    <ul className="space-y-3">{snapshot.state.groups.map((group) => <GroupEditor key={group.id} group={group} state={snapshot.state} selected={selected.includes(group.id)} onSelect={() => setSelected((previous) => previous.includes(group.id) ? previous.filter((id) => id !== group.id) : [...previous, group.id])} onChange={change} />)}</ul>
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className={`${buttonClass} text-accent`} disabled={!ready || !href} onClick={() => { if (href) onExplore(href); }}>{tr("Explore group")}</button>
      {snapshot.status === "conflict" ? <button type="button" className={buttonClass} onClick={() => {
        setSnapshot(readLocalGroups(browserStorage())); setSelected([]); setError(null);
      }}>{tr("Discard memory edits and reload saved groups")}</button> : null}
    </div>
    {selected.length > 0 && !href ? <p role="status" className="text-xs text-muted">{tr("Select a chain and a non-empty public-wallet group. CEX sources and case-distinct addresses that the existing scanner could merge cannot be explored together.")}</p> : null}
    <p className="text-xs text-muted">{tr("Explore opens the existing scanner using only selected group addresses and current chains. Names stay local. Removing an address only removes its group membership; deleting a group does not delete sources or scan results.")}</p>
  </section>;
}
