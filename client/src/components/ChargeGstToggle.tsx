import React from 'react';
import { DEFAULT_GST_PERCENTAGE } from '../utils/totals';

interface ChargeGstToggleProps {
  value: boolean;
  onChange: (value: boolean) => void;
  label?: string;
  note?: React.ReactNode;
}

// "Charge GST" Yes / No. Yes means the default rate (DEFAULT_GST_PERCENTAGE), No means 0%.
const ChargeGstToggle: React.FC<ChargeGstToggleProps> = ({ value, onChange, label = 'Charge GST', note }) => (
  <div>
    <span className="block text-sm font-medium text-gray-700 mb-2">{label}</span>
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-lg border border-gray-300 overflow-hidden">
      {[true, false].map((option) => (
        <button
          key={String(option)}
          type="button"
          role="radio"
          aria-checked={value === option}
          onClick={() => onChange(option)}
          className={`px-4 py-2 text-sm font-medium ${value === option ? 'bg-blue-600 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`}
        >
          {option ? `Yes (${DEFAULT_GST_PERCENTAGE}%)` : 'No'}
        </button>
      ))}
    </div>
    {note && <p className="text-xs text-gray-500 mt-2">{note}</p>}
  </div>
);

export default ChargeGstToggle;
