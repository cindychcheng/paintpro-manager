import React, { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { ProjectArea } from '../services/api';

export const PAINTING = 'Painting';
// Painting-only fields; cleared when an item's type is not Painting (the server does the same)
export const PAINTING_FIELDS: (keyof ProjectArea)[] = [
  'area_type', 'surface_type', 'square_footage', 'ceiling_height', 'prep_requirements',
  'paint_type', 'paint_brand', 'paint_color', 'finish_type', 'number_of_coats'
];

// Does the item hold any painting detail?
export const hasPaintingValues = (item: ProjectArea) =>
  PAINTING_FIELDS.some((field) => {
    const v = (item as any)[field];
    return v !== null && v !== undefined && v !== '';
  });

// A new, empty job item (no painting values pre-filled). jobType null = nothing preselected.
export const newJobItem = (jobType: string | null): ProjectArea => ({
  area_name: '',
  job_type: jobType,
  labor_cost: 0,
  material_cost: 0,
  notes: ''
});

interface JobItemEditorProps {
  item: ProjectArea;
  index: number;
  jobTypes: string[];
  onAddJobType: (name: string) => Promise<{ name?: string; error?: string }>;
  onChange: (changes: Partial<ProjectArea>) => void;
  onRemove?: () => void;
  nameError?: string;
  typeError?: string;
}

const input = 'w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-blue-500 focus:border-blue-500';
const label = 'block text-sm font-medium text-gray-700 mb-1';
const num = (v: string) => (v === '' ? null : parseFloat(v));

const JobItemEditor: React.FC<JobItemEditorProps> = ({ item, index, jobTypes, onAddJobType, onChange, onRemove, nameError, typeError: requiredError }) => {
  const [adding, setAdding] = useState(false);
  const [newType, setNewType] = useState('');
  const [typeError, setTypeError] = useState('');
  const jobType = item.job_type || '';
  // Painting section: for Painting items, and for untyped items from before job types that have
  // painting details filled in (so they can still be seen and edited)
  const showPainting = jobType === PAINTING || (!jobType && hasPaintingValues(item));
  const options = !jobType || jobTypes.includes(jobType) ? jobTypes : [...jobTypes, jobType];

  // Returns false if the person cancels clearing the painting details
  const setJobType = (value: string): boolean => {
    const changes: Partial<ProjectArea> = { job_type: value };
    if (value !== PAINTING) {
      if (hasPaintingValues(item)) {
        const ok = window.confirm(
          `Changing "${item.area_name || `item ${index + 1}`}" to ${value} will clear its painting details ` +
          '(surface, size, paint type, brand, colour, finish, coats, prep). Continue?'
        );
        if (!ok) return false;
      }
      for (const field of PAINTING_FIELDS) (changes as any)[field] = null;
    }
    onChange(changes);
    return true;
  };

  const confirmNewType = async () => {
    const name = newType.trim();
    if (!name) { setTypeError('Enter a name'); return; }
    const result = await onAddJobType(name);
    if (result.error || !result.name) { setTypeError(result.error || 'Could not add the job type'); return; }
    if (!setJobType(result.name)) return;
    setAdding(false);
    setNewType('');
    setTypeError('');
  };

  return (
    <div className="border border-gray-200 rounded-lg p-4">
      <div className="flex items-center justify-between mb-4">
        <h4 className="font-medium text-gray-900">Item {index + 1}</h4>
        {onRemove && (
          <button type="button" onClick={onRemove} className="text-red-600 hover:text-red-800 p-2 -mr-2" aria-label={`Remove item ${index + 1}`}>
            <Trash2 size={16} />
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="sm:col-span-2">
          <label className={label}>Description *</label>
          <input
            type="text"
            value={item.area_name}
            onChange={(e) => onChange({ area_name: e.target.value })}
            className={`${input} ${nameError ? 'border-red-300' : ''}`}
            placeholder="e.g., Kitchen deep clean"
          />
          {nameError && <p className="text-red-500 text-sm mt-1">{nameError}</p>}
        </div>

        <div className="sm:col-span-2">
          <label className={label}>Job type</label>
          {!adding ? (
            <select
              value={jobType}
              onChange={(e) => { const v = e.target.value; if (v === '__add__') setAdding(true); else if (v) setJobType(v); }}
              className={input}
            >
              {!jobType && <option value="">Choose a job type…</option>}
              {options.map((t) => <option key={t} value={t}>{t}</option>)}
              <option value="__add__">+ Add a new type…</option>
            </select>
          ) : (
            <div className="flex gap-2">
              <input
                type="text"
                autoFocus
                maxLength={40}
                value={newType}
                onChange={(e) => setNewType(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); confirmNewType(); } }}
                className={input}
                placeholder="New job type, e.g., Landscaping"
              />
              <button type="button" onClick={confirmNewType} className="px-3 py-2 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700">Add</button>
              <button type="button" onClick={() => { setAdding(false); setNewType(''); setTypeError(''); }} className="px-3 py-2 text-sm border border-gray-300 rounded-lg">Cancel</button>
            </div>
          )}
          {(typeError || requiredError) && <p className="text-red-500 text-sm mt-1">{typeError || requiredError}</p>}
        </div>

        <div>
          <label className={label}>Labour ($)</label>
          <input
            type="number" min="0" step="0.01" inputMode="decimal"
            value={item.labor_cost ?? ''}
            onChange={(e) => onChange({ labor_cost: num(e.target.value) })}
            className={input}
            placeholder={item.labor_hours && item.labor_rate ? `${item.labor_hours} h × ${item.labor_rate}` : '0.00'}
          />
        </div>
        <div>
          <label className={label}>Materials ($)</label>
          <input
            type="number" min="0" step="0.01" inputMode="decimal"
            value={item.material_cost ?? ''}
            onChange={(e) => onChange({ material_cost: num(e.target.value) })}
            className={input}
            placeholder="0.00"
          />
        </div>
        <div className="sm:col-span-2">
          <label className={label}>Notes</label>
          <input
            type="text"
            value={item.notes || ''}
            onChange={(e) => onChange({ notes: e.target.value })}
            className={input}
            placeholder="Optional notes for this item"
          />
        </div>
      </div>

      {showPainting && (
        <div className="mt-4 pt-4 border-t border-gray-100">
          <p className="text-sm font-medium text-gray-600 mb-3">Painting details (optional)</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div>
              <label className={label}>Indoor / outdoor</label>
              <select value={item.area_type ?? ''} onChange={(e) => onChange({ area_type: (e.target.value || null) as ProjectArea['area_type'] })} className={input}>
                <option value="">—</option>
                <option value="indoor">Indoor</option>
                <option value="outdoor">Outdoor</option>
              </select>
            </div>
            <div>
              <label className={label}>Surface</label>
              <select value={item.surface_type ?? ''} onChange={(e) => onChange({ surface_type: e.target.value || null })} className={input}>
                <option value="">—</option>
                {['drywall', 'wood', 'brick', 'stucco', 'metal'].map((s) => <option key={s} value={s}>{s[0].toUpperCase() + s.slice(1)}</option>)}
              </select>
            </div>
            <div>
              <label className={label}>Square footage</label>
              <input type="number" min="0" step="0.1" inputMode="decimal" value={item.square_footage ?? ''} onChange={(e) => onChange({ square_footage: num(e.target.value) })} className={input} />
            </div>
            <div>
              <label className={label}>Ceiling height (ft)</label>
              <input type="number" min="0" step="0.5" inputMode="decimal" value={item.ceiling_height ?? ''} onChange={(e) => onChange({ ceiling_height: num(e.target.value) })} className={input} />
            </div>
            <div>
              <label className={label}>Paint type</label>
              <input type="text" value={item.paint_type ?? ''} onChange={(e) => onChange({ paint_type: e.target.value })} className={input} placeholder="e.g., Latex" />
            </div>
            <div>
              <label className={label}>Paint brand</label>
              <input type="text" value={item.paint_brand ?? ''} onChange={(e) => onChange({ paint_brand: e.target.value })} className={input} />
            </div>
            <div>
              <label className={label}>Paint colour</label>
              <input type="text" value={item.paint_color ?? ''} onChange={(e) => onChange({ paint_color: e.target.value })} className={input} />
            </div>
            <div>
              <label className={label}>Finish</label>
              <input type="text" value={item.finish_type ?? ''} onChange={(e) => onChange({ finish_type: e.target.value })} className={input} placeholder="e.g., Eggshell" />
            </div>
            <div>
              <label className={label}>Coats</label>
              <input type="number" min="0" step="1" value={item.number_of_coats ?? ''} onChange={(e) => onChange({ number_of_coats: num(e.target.value) })} className={input} />
            </div>
            <div className="sm:col-span-2 lg:col-span-3">
              <label className={label}>Prep requirements</label>
              <input type="text" value={item.prep_requirements ?? ''} onChange={(e) => onChange({ prep_requirements: e.target.value })} className={input} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default JobItemEditor;
