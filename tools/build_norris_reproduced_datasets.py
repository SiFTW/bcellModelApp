#!/usr/bin/env python3
"""Build compact tracked cohort-dataset bundles matching the reproduced Norris cohorts.

Reads the verified reproduction mapping/results and writes gzip JSON bundles under
data/cohort/reproduced_datasets/<slug>.json.gz. The server materializes these into
data/cohort/datasets/<slug>/{dataset.json,muts2params.json} so a New run preset can
load the exact dataset + mapping table and rerun the cohort simulation.
"""
import gzip, json, os, math
from collections import Counter, defaultdict
import pandas as pd

APP_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPRO_ROOT = os.environ.get('NORRIS_REPRO_ROOT', os.path.expanduser('~/norris_repro'))
REPRO_RES = os.path.join(REPRO_ROOT, 'results')
OUT_DIR = os.path.join(APP_ROOT, 'data', 'cohort', 'reproduced_datasets')


def clean(v):
    if isinstance(v, dict): return {str(k): clean(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)): return [clean(x) for x in v]
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    if hasattr(v, 'item'):
        try: return clean(v.item())
        except Exception: pass
    return v


def infer_type(gene, alt, source_type=None):
    st = str(source_type or '').upper()
    a = str(alt or '')
    if st in ('CNA','MISSENSE','TRUNC','SPLICE','INFRAME','FUSION','STRUCVAR','OTHER'):
        return st
    if a.upper() in ('AMP', 'HETLOSS'):
        return 'CNA'
    au = a.upper()
    if 'FUSION' in au or 'TRANSLOCATION' in au or 'REARRANGEMENT' in au:
        return 'FUSION'
    if au.endswith('*') or 'FS' in au or 'SPLICE' in au or 'TER' in au:
        return 'TRUNC'
    return 'MISSENSE'


def build_events_c1(ids):
    raw_path = os.environ.get('NORRIS_RAW_TSV', os.path.expanduser('~/mutationalData/cobinedOutput2.tsv'))
    raw = pd.read_csv(raw_path, sep='\t').dropna(subset=['PATIENT','GENE','ALTERATION','TYPE'])
    m = pd.read_csv(os.path.join(REPRO_ROOT, 'data', 'Figure3__muts2ParamsNEW.csv'))
    m = m[m.PARAMETER.astype(str) != '0']
    mp = defaultdict(list)
    for r in m.itertuples():
        mp[(str(r.TYPE), str(r.GENE), str(r.ALTERATION))].append((str(r.PARAMETER), float(r.AMOUNT)))
    ev = {pid: [] for pid in ids}
    for r in raw.itertuples():
        pid = str(r.PATIENT)
        if pid not in ev:
            continue
        for p, v in mp.get((str(r.TYPE), str(r.GENE), str(r.ALTERATION)), []):
            ev[pid].append((str(r.GENE), str(r.ALTERATION), p, float(v), str(r.TYPE)))
    return ev, m


def build_events_from_json(csv_path, ids, sample_col=None):
    d = pd.read_csv(csv_path)
    ev = {pid: [] for pid in ids}
    for r in d.itertuples():
        pid = str(getattr(r, sample_col or 'patient_ID'))
        if pid not in ev:
            continue
        for item in json.loads(r.events):
            g, a, p, v = item
            ev[pid].append((str(g), str(a), str(p), float(v), infer_type(g, a)))
    return ev


def build_dataset(coh, cfg):
    slug = cfg['dataset_id']
    joined = pd.read_csv(os.path.join(REPRO_RES, f'{coh}_joined_final.csv'))
    ids = [str(x) for x in joined.patient_ID.tolist()]
    if coh == 'C1':
        events, full_table = build_events_c1(ids)
    elif coh == 'C2':
        events = build_events_from_json(os.path.join(REPRO_RES, 'C2_patient_mods.csv'), ids)
        full_table = None
    elif coh == 'C4':
        # map base patient -> selected first sample and its events
        pm = pd.read_csv(os.path.join(REPRO_RES, 'C4_patient_mods.csv'))
        sm = pd.read_csv(os.path.join(REPRO_RES, 'C4_sample_mods.csv'))
        sample_by_base = dict(zip(pm.patient_ID.astype(str), pm.sample_ID.astype(str)))
        sm_by_pid = sm.set_index('patient_ID')
        events = {pid: [] for pid in ids}
        for pid in ids:
            sid = sample_by_base.get(pid)
            if not sid or sid not in sm_by_pid.index:
                continue
            for item in json.loads(sm_by_pid.loc[sid, 'events']):
                g, a, p, v = item
                events[pid].append((str(g), str(a), str(p), float(v), infer_type(g, a)))
    else:
        raise ValueError(coh)

    # Build variant/table maps; conflict check
    keymap = {}
    variant_meta = {}
    for pid, evs in events.items():
        for g, a, p, v, typ in evs:
            k = (g.upper(), a.upper())
            if k in keymap and keymap[k] != (p, v):
                raise ValueError(f'{coh} conflicting mapping for {k}: {keymap[k]} vs {(p,v)}')
            keymap[k] = (p, v)
            if k not in variant_meta:
                variant_meta[k] = {'gene': g, 'alteration': a, 'type': typ}
    # table rows
    if coh == 'C1':
        table_rows = []
        for r in full_table.itertuples():
            table_rows.append({
                'type': str(r.TYPE), 'alteration': str(r.ALTERATION), 'gene': str(r.GENE),
                'parameter': str(r.PARAMETER), 'amount': float(r.AMOUNT), 'source': 'Norris et al. (Figure 3 muts2ParamsNEW)',
            })
    else:
        table_rows = []
        for k, (p, v) in sorted(keymap.items()):
            meta = variant_meta[k]
            table_rows.append({
                'type': meta['type'], 'alteration': meta['alteration'], 'gene': meta['gene'],
                'parameter': p, 'amount': float(v), 'source': 'Published reproduction mapping',
            })

    # variant registry
    variants = []
    vmap = {}
    for k, meta in sorted(variant_meta.items()):
        vid = f"{meta['gene'].upper()}|{meta['type']}|{meta['alteration'].upper()}"
        vmap[k] = vid
        variants.append({
            'variant_id': vid, 'gene': meta['gene'], 'alteration': meta['alteration'],
            'mutation_type': meta['type'], 'functional': True,
            'classification': 'CNA_' + meta['alteration'] if meta['type'] == 'CNA' else meta['type'],
            'consequence': 'copy_number_alteration' if meta['type'] == 'CNA' else '',
            'patients': [], 'sample_ids': [], 'n_patients': 0, 'n_rows': 0,
        })
    vbyid = {v['variant_id']: v for v in variants}

    # clinical + survival + patient variants
    clinical_fields = [c for c in joined.columns if c not in cfg['model_exclude'] and c not in ('patient_ID', 'PFS_time', 'PFS_status', 'OS_time', 'OS_status', 'PFS_status_string', 'OS_status_string')]
    # keep selected informative clinical fields
    keep_fields = [c for c in cfg['clinical_fields'] if c in joined.columns]
    clinical_columns = list(keep_fields)
    # survival columns definitions
    metric_defs = []
    for mid in cfg['metric_order']:
        tcol, ecol = f'{mid}_time', f'{mid}_status'
        if tcol not in joined.columns: continue
        nvals = 0; nevents = 0
        for _, row in joined.iterrows():
            t = row.get(tcol); e = row.get(ecol)
            if pd.isna(t) or pd.isna(e): continue
            nvals += 1; nevents += int(round(float(e)))
        metric_defs.append({'id': mid, 'label': {'PFS':'Progression-free survival (PFS)','OS':'Overall survival (OS)'}.get(mid, mid),
                            'time_field': tcol, 'status_field': ecol, 'unit': 'months',
                            'n_valid': nvals, 'n_events': nevents})
    # clinical columns include time/status source fields so detection would work if re-parsed
    clinical_columns = keep_fields + [m['time_field'] for m in metric_defs] + [m['status_field'] for m in metric_defs]

    patients = []
    for row in joined.to_dict('records'):
        pid = str(row['patient_ID'])
        clin = {}
        for f in keep_fields:
            v = row.get(f)
            if not pd.isna(v): clin[f] = clean(v)
        # include time/status fields in clinical dict to mirror parsed datasets
        for m in metric_defs:
            for f in (m['time_field'], m['status_field']):
                v = row.get(f)
                if not pd.isna(v): clin[f] = clean(v)
        surv = {}
        for m in metric_defs:
            mid = m['id']; t = row.get(m['time_field']); e = row.get(m['status_field'])
            if pd.isna(t) or pd.isna(e): continue
            months = float(t) / (30.4375 if coh == 'C2' else 1.0)
            surv[mid] = {'time': round(months, 8), 'event': int(round(float(e)))}
        vids = []
        for g, a, p, v, typ in events.get(pid, []):
            vid = vmap[(g.upper(), a.upper())]
            vids.append(vid)
            vv = vbyid[vid]
            vv['n_rows'] += 1
            if pid not in vv['patients']:
                vv['patients'].append(pid)
            if pid not in vv['sample_ids']:
                vv['sample_ids'].append(pid)
        patients.append({
            'patient_id': pid, 'sample_ids': [pid], 'clinical': clin, 'sample_clinical': [],
            'survival': surv, 'variant_ids': vids,
            'mutation_rows': len(vids), 'nonfunctional_rows': 0, 'mutation_count': len(vids),
        })
    for v in variants:
        v['n_patients'] = len(v['patients']); v['n_samples'] = len(v['sample_ids'])
    stats = {
        'n_patients': len(patients), 'n_samples': sum(len(p.get('sample_ids') or []) for p in patients),
        'n_clinical_columns': len(clinical_columns),
        'raw_mutation_rows': sum(p['mutation_rows'] for p in patients),
        'functional_mutation_rows': sum(p['mutation_rows'] for p in patients),
        'nonfunctional_rows': 0, 'unique_variants': len(variants), 'n_genes': len({v['gene'] for v in variants}),
        'n_structural_variants': sum(1 for v in variants if v['mutation_type'] in ('FUSION','STRUCVAR')),
        'n_cna_events': sum(1 for v in variants if v['mutation_type'] == 'CNA'),
    }
    study = cfg['study']
    dataset = {
        'id': slug, 'filename': cfg['dataset_file'], 'created': '2026-12-19T04:30:00',
        'study': study, 'clinical_columns': clinical_columns, 'clinical_metrics': metric_defs,
        'patients': patients, 'variants': variants, 'stats': stats,
        'oncokb': {'active': False, 'scope': 'mapped', 'annotated': 0, 'kept': 0, 'filtered': 0, 'total_targets': 0, 'updated': None},
        'table_summary': {'rows': len(table_rows), 'updated': '2026-12-19T04:30:00'},
    }
    table = []
    for r in table_rows:
        # mimic load_default_table normalized rows
        table.append({
            'type': str(r['type']).upper(), 'alteration': str(r['alteration']),
            'gene': str(r['gene']), 'parameter': str(r['parameter']), 'amount': r['amount'],
            'effect': 'GOF' if float(r['amount']) > 1.000000001 else ('LOF' if float(r['amount']) < 0.999999999 else 'neutral'),
            'source': r['source'], 'notes': '',
        })
    os.makedirs(OUT_DIR, exist_ok=True)
    outpath = os.path.join(OUT_DIR, slug + '.json.gz')
    with gzip.open(outpath, 'wt', encoding='utf-8') as f:
        json.dump(clean({'slug': slug, 'dataset': dataset, 'table': table}), f, separators=(',', ':'), allow_nan=False)
    print('wrote', outpath, os.path.getsize(outpath), 'bytes;', len(patients), 'patients;', len(variants), 'variants;', len(table_rows), 'table rows')


def main():
    ex = 'model_exclude'
    build_dataset('C1', {
        'dataset_id': 'norris-c1-chapuy-dfci-2018',
        'dataset_file': 'dlbcl_dfci_2018.tar.gz',
        'metric_order': ['PFS', 'OS'],
        'clinical_fields': ['Cluster(number)', 'IPI(number)', 'COO', 'PFS_status_string', 'OS_status_string'],
        'model_exclude': [],
        'study': {'id': 'norris-c1-chapuy-dfci-2018', 'name': 'Chapuy/DFCI 2018 DLBCL (C1) — published reproduction dataset',
                  'citation': 'Chapuy et al., Nature Medicine 2018; Norris et al., Blood Cancer Journal 2024',
                  'pmid': '30420632', 'description': 'Published 112-patient Figure 4/5 cohort with exact mapped mutation-to-parameter events.'},
    })
    build_dataset('C2', {
        'dataset_id': 'norris-c2-lacy-2020',
        'dataset_file': 'Lacy et al. 2020 supplementary S2/S3/S4 (strict C2, 354 patients)',
        'metric_order': ['PFS', 'OS'],
        'clinical_fields': ['age_gt_60', 'IPI', 'rchop_treated', 'de_novo', 'cluster_AIC', 'cluster_ICL', 'cell_of_origin'],
        'model_exclude': [],
        'study': {'id': 'norris-c2-lacy-2020', 'name': 'Lacy et al. 2020 DLBCL (C2 strict) — published reproduction dataset',
                  'citation': 'Lacy et al., Blood 2020; Norris et al., Blood Cancer Journal 2024',
                  'pmid': '32081871', 'description': 'Published 354-patient strict R-CHOP cohort with exact mapped S2/S3 events.'},
    })
    build_dataset('C4', {
        'dataset_id': 'norris-c4-msk-impact-2024',
        'dataset_file': 'mbn_msk_2024.tar.gz (published Figure 4/5 cohort selection)',
        'metric_order': ['OS'],
        'clinical_fields': ['Stage', 'Prior'],
        'model_exclude': [],
        'study': {'id': 'norris-c4-msk-impact-2024', 'name': 'MSK-IMPACT Heme 2024 DLBCL (C4) — published reproduction dataset',
                  'citation': 'MSK-IMPACT Heme 2024; Norris et al., Blood Cancer Journal 2024',
                  'pmid': '', 'description': 'Published 276-patient clinical cohort with first-sample exact mapped events.'},
    })


if __name__ == '__main__':
    main()
