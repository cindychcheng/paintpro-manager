import React from 'react';
import { MapPin } from 'lucide-react';
import { ProjectArea } from '../services/api';

const PAINTING = 'Painting';
const money = (amount: number | null | undefined) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Number(amount) || 0);

// Read-only list of job items for the estimate and invoice detail screens.
// Painting details appear on Painting items and on untyped items from before job types, and only
// the ones that are filled in. Untyped items show no type badge.
const JobItemsView: React.FC<{ items?: ProjectArea[] }> = ({ items }) => {
  if (!items || items.length === 0) return null;
  return (
    <div className="px-6 py-4">
      <h3 className="text-lg font-semibold text-gray-900 mb-3 flex items-center gap-2">
        <MapPin className="text-blue-600" size={20} />
        Job items
      </h3>
      <div className="space-y-4">
        {items.map((item, index) => {
          const jobType = item.job_type || '';
          const painting = jobType === PAINTING || jobType === ''
            ? ([
                ['Indoor / outdoor', item.area_type],
                ['Surface', item.surface_type],
                ['Size', item.square_footage ? `${item.square_footage} sq ft` : null],
                ['Ceiling', item.ceiling_height ? `${item.ceiling_height} ft` : null],
                ['Paint type', item.paint_type],
                ['Brand', item.paint_brand],
                ['Colour', item.paint_color],
                ['Finish', item.finish_type],
                ['Coats', item.number_of_coats],
                ['Prep', item.prep_requirements]
              ] as [string, unknown][]).filter(([, v]) => v !== null && v !== undefined && v !== '')
            : [];
          return (
            <div key={item.id ?? index} className="bg-gray-50 rounded-lg p-4">
              <div className="flex justify-between items-start mb-3 gap-3">
                <h4 className="font-semibold text-gray-900">{item.area_name}</h4>
                {jobType && (
                  <span className="px-2 py-1 text-xs font-medium rounded bg-blue-100 text-blue-800 whitespace-nowrap">{jobType}</span>
                )}
              </div>
              <div className="grid grid-cols-2 gap-3 text-sm">
                <div>
                  <span className="text-gray-500">Labour:</span>
                  <div className="font-medium">{money(item.labor_cost)}</div>
                </div>
                <div>
                  <span className="text-gray-500">Materials:</span>
                  <div className="font-medium">{money(item.material_cost)}</div>
                </div>
              </div>
              {painting.length > 0 && (
                <div className="mt-3 grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
                  {painting.map(([label, value]) => (
                    <div key={label}>
                      <span className="text-gray-500">{label}:</span>
                      <div className="font-medium">{String(value)}</div>
                    </div>
                  ))}
                </div>
              )}
              {item.notes && (
                <div className="mt-3">
                  <span className="text-gray-500 text-sm">Notes:</span>
                  <div className="text-gray-900 text-sm mt-1">{item.notes}</div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default JobItemsView;
