import React, { useState, useEffect } from 'react';
import JobItemEditor, { newJobItem, PAINTING } from './JobItemEditor';
import { useJobTypes } from '../hooks/useJobTypes';
import { Save, ArrowLeft, AlertCircle, Edit3, Plus, Trash2 } from 'lucide-react';
import { Invoice, ProjectArea } from '../services/api';
import apiService from '../services/api';
import PropertyAddressInput from './PropertyAddressInput';
import { computeTotals, totalsFromSubtotal, DEFAULT_GST_PERCENTAGE } from '../utils/totals';

interface InvoiceEditProps {
  invoice: Invoice;
  onSave: (updatedInvoice: Invoice) => void;
  onCancel: () => void;
}

interface EditableInvoiceData {
  title: string;
  description: string;
  due_date: string;
  payment_terms: string;
  terms_and_notes: string;
  created_at: string;
  project_areas: ProjectArea[];
  gst_percentage: number;
  property_address: string;
}

const InvoiceEdit: React.FC<InvoiceEditProps> = ({ invoice, onSave, onCancel }) => {
  const [formData, setFormData] = useState<EditableInvoiceData>({
    title: invoice.title,
    description: invoice.description || '',
    due_date: invoice.due_date || '',
    payment_terms: invoice.payment_terms,
    terms_and_notes: invoice.terms_and_notes || '',
    created_at: invoice.created_at ? invoice.created_at.split('T')[0] : '',
    project_areas: invoice.project_areas || [],
    gst_percentage: invoice.gst_percentage ?? DEFAULT_GST_PERCENTAGE,
    property_address: invoice.property_address || ''
  });

  // GST rate can be changed only while the invoice is a draft (the server enforces this too)
  const canEditGst = invoice.status === 'draft';

  const [errors, setErrors] = useState<Record<string, string>>({});
  const { jobTypes, addJobType } = useJobTypes();
  const updateItem = (index: number, changes: Partial<ProjectArea>) =>
    setFormData(prev => ({
      ...prev,
      project_areas: prev.project_areas.map((a, i) => (i === index ? { ...a, ...changes } : a)) as typeof prev.project_areas
    }));
  const [isSubmitting, setIsSubmitting] = useState(false);

  const formatCurrency = (amount: number) => {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD'
    }).format(amount);
  };

  // Same formula the server saves, with the invoice's own (edited) GST rate:
  // - areas edited: recomputed from the areas, no markup (invoices carry none)
  // - areas unchanged: the current pre-tax subtotal is kept and the rate applied to it
  // Unedited areas are left out of the save, so the server keeps the subtotal (see handleSubmit)
  const areasEdited = JSON.stringify(formData.project_areas) !== JSON.stringify(invoice.project_areas || []);
  const calculateTotals = () => {
    const gstPercentage = Number.isFinite(formData.gst_percentage) ? formData.gst_percentage : 0;
    const fromAreas = computeTotals({ areas: formData.project_areas, markupPercentage: 0, gstPercentage });
    if (areasEdited || invoice.subtotal_amount === null || invoice.subtotal_amount === undefined) return fromAreas;
    return { ...fromAreas, ...totalsFromSubtotal(Number(invoice.subtotal_amount), gstPercentage) };
  };

  const addProjectArea = () => {
    setFormData(prev => {
      const last = prev.project_areas[prev.project_areas.length - 1] as ProjectArea | undefined;
      return { ...prev, project_areas: [...prev.project_areas, newJobItem(last?.job_type || null)] };
    });
  };

  const removeProjectArea = (index: number) => {
    if (formData.project_areas.length > 1) {
      setFormData(prev => ({
        ...prev,
        project_areas: prev.project_areas.filter((_, i) => i !== index)
      }));
    }
  };


  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    // Basic validation
    const newErrors: Record<string, string> = {};
    if (!formData.title.trim()) newErrors.title = 'Title is required';
    if (canEditGst && (!Number.isFinite(formData.gst_percentage) || formData.gst_percentage < 0 || formData.gst_percentage > 100)) {
      newErrors.gst_percentage = 'GST rate must be a number from 0 to 100';
    }

    formData.project_areas.forEach((area, index) => {
      if (!area.area_name.trim()) newErrors[`area_${index}_name`] = 'Description is required';
      // New items need a job type (items copied into a new version keep their source's, even if empty)
      if (!(area as any).id && !(area as any).job_type && !(area as any).from_previous_version) {
        newErrors[`area_${index}_type`] = 'Choose a job type';
      }
    });
    
    if (Object.keys(newErrors).length > 0) {
      setErrors(newErrors);
      return;
    }

    setIsSubmitting(true);
    try {
      // Call API to update invoice
      const response = await fetch(`/api/invoices/${invoice.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        // Areas are sent only when edited (sending them recomputes totals from the areas, which
        // carry no markup); the GST rate only on drafts
        body: JSON.stringify({
          ...formData,
          project_areas: areasEdited ? formData.project_areas : undefined,
          gst_percentage: canEditGst ? formData.gst_percentage : undefined,
          // Property address, like the GST rate, can only change while the invoice is a draft
          property_address: canEditGst ? formData.property_address : undefined
        }),
      });

      const result = await response.json().catch(() => null);

      if (!response.ok || !result) {
        setErrors({ submit: result?.error || `Failed to update invoice (HTTP ${response.status})` });
        return;
      }

      if (result.success) {
        onSave(result.data);
      } else {
        setErrors({ submit: result.error || 'Failed to update invoice' });
      }
    } catch (error) {
      console.error('Error updating invoice:', error);
      setErrors({ submit: 'Failed to update invoice. Please try again.' });
    } finally {
      setIsSubmitting(false);
    }
  };

  const totals = calculateTotals();

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <button
            onClick={onCancel}
            className="text-gray-600 hover:text-gray-900 p-2"
          >
            <ArrowLeft size={20} />
          </button>
          <div>
            <h2 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
              <Edit3 className="text-blue-600" size={24} />
              Edit Invoice - {invoice.invoice_number}
            </h2>
            <p className="text-gray-600">Make adjustments to pricing, terms, and other invoice details</p>
          </div>
        </div>
        <div className="flex gap-3">
          <button
            type="button"
            onClick={onCancel}
            className="px-4 py-2 border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50"
          >
            Cancel
          </button>
          <button
            onClick={handleSubmit}
            disabled={isSubmitting}
            className="bg-blue-600 text-white px-6 py-2 rounded-lg font-medium hover:bg-blue-700 transition-colors flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Save size={20} />
            {isSubmitting ? 'Saving...' : 'Save Changes'}
          </button>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="space-y-6">
        {/* Error Display */}
        {errors.submit && (
          <div className="bg-red-50 border border-red-200 rounded-lg p-4">
            <div className="flex items-center gap-2 text-red-800">
              <AlertCircle size={20} />
              <span className="font-medium">Error updating invoice</span>
            </div>
            <p className="text-red-600 mt-1">{errors.submit}</p>
          </div>
        )}

        {/* Basic Information */}
        <div className="bg-white rounded-lg shadow p-6">
          <h3 className="text-lg font-semibold text-gray-900 mb-4">Invoice Information</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="md:col-span-2">
              <label className="block text-sm font-medium text-gray-700 mb-2">
                Project Title *
              </label>
              <input
                type="text"
                value={formData.title}
                onChange={(e) => setFormData(prev => ({ ...prev, title: e.target.value }))}
                className={`w-full border rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 ${
                  errors.title ? 'border-red-300' : 'border-gray-300'
                }`}
                placeholder="e.g., Unit 304 - Kitchen repairs and cleaning"
              />
              {errors.title && <p className="text-red-500 text-sm mt-1">{errors.title}</p>}
            </div>

            <div className="md:col-span-2">
              <PropertyAddressInput
                value={formData.property_address}
                onChange={(value) => setFormData(prev => ({ ...prev, property_address: value }))}
                disabled={!canEditGst}
              />
              {!canEditGst && (
                <p className="text-sm text-gray-500 mt-1">The property address can only be changed while the invoice is a draft.</p>
              )}
            </div>
            
            <div className="md:col-span-2">
              <label className="block text-sm font-medium text-gray-700 mb-2">
                Description
              </label>
              <textarea
                value={formData.description}
                onChange={(e) => setFormData(prev => ({ ...prev, description: e.target.value }))}
                rows={3}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                placeholder="Detailed description of the project..."
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">
                Due Date
              </label>
              <input
                type="date"
                value={formData.due_date}
                onChange={(e) => setFormData(prev => ({ ...prev, due_date: e.target.value }))}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">
                Payment Terms
              </label>
              <select
                value={formData.payment_terms}
                onChange={(e) => setFormData(prev => ({ ...prev, payment_terms: e.target.value }))}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
              >
                <option value="Net 30">Net 30</option>
                <option value="Net 15">Net 15</option>
                <option value="Due on Receipt">Due on Receipt</option>
                <option value="Net 60">Net 60</option>
                <option value="Custom">Custom</option>
              </select>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">
                Invoice Date
              </label>
              <input
                type="date"
                value={formData.created_at}
                onChange={(e) => setFormData(prev => ({ ...prev, created_at: e.target.value }))}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
              />
            </div>
          </div>
        </div>

        {/* Job items */}
        <div className="bg-white rounded-lg shadow p-4 sm:p-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-4 sm:mb-6">
            <h3 className="text-lg font-semibold text-gray-900">Job items</h3>
            <button
              type="button"
              onClick={addProjectArea}
              className="w-full sm:w-auto bg-blue-500 text-white px-4 py-3 sm:py-2 rounded-lg hover:bg-blue-600 transition-colors flex items-center justify-center gap-2"
            >
              <Plus size={16} />
              Add item
            </button>
          </div>
          {errors.areas && <p className="text-red-500 text-sm mb-4">{errors.areas}</p>}
          <div className="space-y-4 sm:space-y-6">
            {formData.project_areas.map((area, index) => (
              <JobItemEditor
                key={(area as any).id ?? `new-${index}`}
                item={area as ProjectArea}
                index={index}
                jobTypes={jobTypes}
                onAddJobType={addJobType}
                onChange={(changes) => updateItem(index, changes)}
                onRemove={formData.project_areas.length > 1 ? () => removeProjectArea(index) : undefined}
                nameError={errors[`area_${index}_name`]}
                typeError={errors[`area_${index}_type`]}
              />
            ))}
          </div>
        </div>

        {/* Cost Summary */}
        <div className="bg-white rounded-lg shadow p-6">
          <h3 className="text-lg font-semibold text-gray-900 mb-4">Cost Summary</h3>
          <div className="mb-4 max-w-xs">
            <label htmlFor="invoice-gst-percentage" className="block text-sm font-medium text-gray-700 mb-2">
              GST rate (%)
            </label>
            <input
              id="invoice-gst-percentage"
              type="number"
              min="0"
              max="100"
              step="0.01"
              value={Number.isFinite(formData.gst_percentage) ? formData.gst_percentage : ''}
              onChange={(e) => setFormData(prev => ({ ...prev, gst_percentage: e.target.value === '' ? NaN : parseFloat(e.target.value) }))}
              disabled={!canEditGst}
              readOnly={!canEditGst}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 disabled:bg-gray-100 disabled:text-gray-500"
            />
            {!canEditGst && (
              <p className="text-sm text-gray-500 mt-1">GST can only be changed while the invoice is a draft.</p>
            )}
            {errors.gst_percentage && (
              <p className="text-sm text-red-600 mt-1">{errors.gst_percentage}</p>
            )}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <div className="bg-gray-50 p-4 rounded-lg">
              <div className="text-sm text-gray-600">Labor Cost</div>
              <div className="text-xl font-bold text-gray-900">{formatCurrency(totals.labor_cost)}</div>
            </div>
            <div className="bg-gray-50 p-4 rounded-lg">
              <div className="text-sm text-gray-600">Material Cost</div>
              <div className="text-xl font-bold text-gray-900">{formatCurrency(totals.material_cost)}</div>
            </div>
            {totals.gst_percentage !== 0 && (
              <div className="bg-gray-50 p-4 rounded-lg">
                <div className="text-sm text-gray-600">GST ({totals.gst_percentage}%)</div>
                <div className="text-xl font-bold text-gray-900">{formatCurrency(totals.gst_amount)}</div>
              </div>
            )}
            <div className="bg-blue-50 p-4 rounded-lg border-2 border-blue-200">
              <div className="text-sm text-blue-600 font-medium">Total Amount</div>
              <div className="text-2xl font-bold text-blue-900">{formatCurrency(totals.total_amount)}</div>
            </div>
          </div>
        </div>

        {/* Terms and Notes */}
        <div className="bg-white rounded-lg shadow p-6">
          <h3 className="text-lg font-semibold text-gray-900 mb-4">Terms and Notes</h3>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">
              Additional Terms, Conditions, and Notes
            </label>
            <textarea
              value={formData.terms_and_notes}
              onChange={(e) => setFormData(prev => ({ ...prev, terms_and_notes: e.target.value }))}
              rows={6}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
              placeholder="Enter any specific terms, conditions, warranty information, payment terms, discount explanations, or special notes for this invoice..."
            />
            <p className="text-sm text-gray-500 mt-2">
              Use this section to explain pricing adjustments, provide warranty information, or add any other relevant details.
            </p>
          </div>
        </div>
      </form>
    </div>
  );
};

export default InvoiceEdit;