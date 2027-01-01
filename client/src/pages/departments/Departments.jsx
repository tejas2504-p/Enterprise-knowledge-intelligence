import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  Archive,
  Building2,
  Edit3,
  Layers,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  UserCheck,
  Users,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import {
  archiveDepartment,
  deleteDepartment,
  getDepartments,
} from '../../services/departmentService';
import {
  canCreateDepartment,
  canDeleteDepartment,
  canManageDepartment,
} from '../../utils/permissions';
import { StatusBadge } from '../../components/ui/Badge';
import { Button } from '../../components/ui/Button';
import { Card, CardContent } from '../../components/ui/Card';
import { ConfirmationDialog } from '../../components/ui/ConfirmationDialog';
import { EmptyState } from '../../components/ui/EmptyState';
import { CardSkeleton, StatsSkeleton } from '../../components/ui/LoadingState';
import { StatCard } from '../../components/ui/StatCard';

export default function Departments() {
  const { user } = useAuth();
  const navigate = useNavigate();

  const [departments, setDepartments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('active');

  const [confirmAction, setConfirmAction] = useState(null);
  const [submittingAction, setSubmittingAction] = useState(false);

  const loadDepartments = useCallback(async (statusVal = statusFilter) => {
    setError('');
    try {
      const response = await getDepartments({ status: statusVal });
      setDepartments(response.data || []);
    } catch (err) {
      setError(
        err.response?.data?.message || 'Failed to load departments. Please try again.'
      );
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    let mounted = true;
    const init = async () => {
      try {
        const response = await getDepartments({ status: statusFilter });
        if (mounted) {
          setDepartments(response.data || []);
          setError('');
        }
      } catch (err) {
        if (mounted) {
          setError(
            err.response?.data?.message || 'Failed to load departments. Please try again.'
          );
        }
      } finally {
        if (mounted) setLoading(false);
      }
    };
    init();
    return () => {
      mounted = false;
    };
  }, [statusFilter]);

  const filteredDepartments = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return departments.filter((dept) => {
      if (!q) return true;
      const headName = dept.departmentHead?.name || '';
      return (
        (dept.name || '').toLowerCase().includes(q) ||
        (dept.description || '').toLowerCase().includes(q) ||
        headName.toLowerCase().includes(q)
      );
    });
  }, [departments, searchTerm]);

  const stats = useMemo(() => {
    const activeCount = departments.filter((d) => (d.status || 'active') === 'active').length;
    const totalTeams = departments.reduce((acc, d) => acc + (d.teamCount || 0), 0);
    const assignedHeads = departments.filter((d) => Boolean(d.departmentHead)).length;
    return { activeCount, totalTeams, assignedHeads };
  }, [departments]);

  const handleConfirm = async () => {
    if (!confirmAction) return;
    setSubmittingAction(true);
    setActionError('');

    try {
      if (confirmAction.type === 'archive') {
        await archiveDepartment(confirmAction.dept._id);
      } else if (confirmAction.type === 'delete') {
        await deleteDepartment(confirmAction.dept._id, {
          force: Boolean(confirmAction.force),
        });
      }
      setConfirmAction(null);
      setLoading(true);
      await loadDepartments(statusFilter);
    } catch (err) {
      if (err.response?.status === 409 && confirmAction.type === 'delete' && !confirmAction.force) {
        const deps = err.response?.data?.data || {};
        setConfirmAction({
          type: 'delete',
          force: true,
          dept: confirmAction.dept,
          dependencyNote: `This department currently has ${deps.teamCount || 0} team(s) and ${deps.knowledgeBaseCount || 0} knowledge base reference(s). Continuing will permanently delete its teams and detach department references.`,
        });
      } else {
        setActionError(
          err.response?.data?.message || 'Operation failed. Please try again.'
        );
        setConfirmAction(null);
      }
    } finally {
      setSubmittingAction(false);
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-8">
      {/* Header */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 tracking-tight">
            Departments
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Manage organizational units, department leadership, and nested teams.
          </p>
        </div>

        <div className="flex items-center gap-3 w-full md:w-auto justify-end">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setLoading(true);
              loadDepartments(statusFilter);
            }}
            disabled={loading}
            className="gap-1.5"
          >
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
            <span>Refresh</span>
          </Button>
          {canCreateDepartment(user) && (
            <Button
              onClick={() => navigate('/departments/create')}
              className="gap-2 shadow-sm"
            >
              <Plus size={18} />
              <span>Create Department</span>
            </Button>
          )}
        </div>
      </div>

      {/* Stats */}
      {loading && departments.length === 0 ? (
        <StatsSkeleton count={3} />
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-5">
          <StatCard
            title="Active Departments"
            value={stats.activeCount}
            icon={Building2}
            description={user?.organization || 'Current organization'}
          />
          <StatCard
            title="Active Teams"
            value={stats.totalTeams}
            icon={Users}
            description="Across listed departments"
          />
          <StatCard
            title="Heads Assigned"
            value={stats.assignedHeads}
            icon={UserCheck}
            description="Designated department leaders"
          />
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-4 bg-white p-4 rounded-xl border border-slate-200/80 shadow-sm">
        <div className="relative flex-1 max-w-md">
          <Search
            className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400"
            size={18}
          />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search departments or department head..."
            className="w-full pl-10 pr-4 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500 bg-slate-50/50 transition-all"
          />
        </div>

        <div className="flex items-center gap-3">
          <select
            aria-label="Filter department status"
            value={statusFilter}
            onChange={(e) => {
              setLoading(true);
              setStatusFilter(e.target.value);
            }}
            className="text-sm border border-slate-200 rounded-lg px-3 py-2 bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-primary-500/20 cursor-pointer"
          >
            <option value="active">Active</option>
            <option value="archived">Archived</option>
            <option value="all">All Status</option>
          </select>
        </div>
      </div>

      {/* Alerts */}
      {(error || actionError) && (
        <div className="flex items-center justify-between p-4 bg-red-50 text-red-700 rounded-xl border border-red-200">
          <div className="flex items-center gap-3">
            <AlertCircle size={20} className="shrink-0" />
            <p className="text-sm font-medium">{error || actionError}</p>
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setActionError('');
              setLoading(true);
              loadDepartments(statusFilter);
            }}
            className="border-red-300 text-red-700 hover:bg-red-100"
          >
            Retry
          </Button>
        </div>
      )}

      {/* Content */}
      {loading ? (
        <CardSkeleton count={6} />
      ) : filteredDepartments.length === 0 ? (
        <EmptyState
          icon={Building2}
          title={searchTerm ? 'No matching departments' : 'No departments yet'}
          description={
            searchTerm
              ? `No departments match "${searchTerm}". Adjust your search or status filter.`
              : 'Create your first department to structure teams, leadership, and access boundaries.'
          }
          actionLabel={!searchTerm && canCreateDepartment(user) ? 'Create Department' : undefined}
          onAction={
            !searchTerm && canCreateDepartment(user)
              ? () => navigate('/departments/create')
              : undefined
          }
        />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {filteredDepartments.map((dept) => {
            const canEdit = canManageDepartment(user, dept);
            const canRemove = canDeleteDepartment(user, dept);
            const isArchived = (dept.status || 'active') === 'archived';

            return (
              <Card
                key={dept._id}
                className="flex flex-col justify-between border-slate-200 hover:border-primary-300 transition-all shadow-sm bg-white"
              >
                <CardContent className="p-6 space-y-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-10 h-10 rounded-lg bg-primary-50 text-primary-600 flex items-center justify-center shrink-0">
                        <Building2 size={20} />
                      </div>
                      <div className="min-w-0">
                        <Link
                          to={`/departments/${dept._id}`}
                          className="font-semibold text-slate-900 hover:text-primary-600 transition-colors block truncate"
                        >
                          {dept.name}
                        </Link>
                        <p className="text-xs text-slate-500 truncate">
                          {dept.organization}
                        </p>
                      </div>
                    </div>
                    <StatusBadge status={dept.status || 'active'} />
                  </div>

                  <p className="text-sm text-slate-600 line-clamp-2 min-h-[2.5rem]">
                    {dept.description || 'No description provided for this department.'}
                  </p>

                  <div className="pt-2 space-y-2 border-t border-slate-100 text-xs text-slate-600">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500">Department Head</span>
                      <span className="font-medium text-slate-800 truncate max-w-[160px]">
                        {dept.departmentHead?.name || 'Unassigned'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500">Active Teams</span>
                      <span className="inline-flex items-center gap-1 font-medium text-slate-800">
                        <Layers size={13} className="text-primary-600" />
                        {dept.teamCount ?? 0}
                      </span>
                    </div>
                  </div>
                </CardContent>

                <div className="px-6 py-3 bg-slate-50/70 border-t border-slate-100 flex items-center justify-between gap-2 rounded-b-lg">
                  <Link
                    to={`/departments/${dept._id}`}
                    className="text-xs font-medium text-primary-600 hover:text-primary-700"
                  >
                    View Details →
                  </Link>
                  <div className="flex items-center gap-1">
                    {canEdit && (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Edit ${dept.name}`}
                        onClick={() => navigate(`/departments/${dept._id}/edit`)}
                        className="h-8 px-2 text-slate-600 hover:text-slate-900"
                      >
                        <Edit3 size={14} />
                      </Button>
                    )}
                    {canRemove && !isArchived && (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Archive ${dept.name}`}
                        onClick={() => setConfirmAction({ type: 'archive', dept })}
                        className="h-8 px-2 text-amber-600 hover:text-amber-700 hover:bg-amber-50"
                      >
                        <Archive size={14} />
                      </Button>
                    )}
                    {canRemove && (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Delete ${dept.name}`}
                        onClick={() => setConfirmAction({ type: 'delete', dept, force: false })}
                        className="h-8 px-2 text-red-600 hover:text-red-700 hover:bg-red-50"
                      >
                        <Trash2 size={14} />
                      </Button>
                    )}
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {/* Confirmation Dialog */}
      <ConfirmationDialog
        isOpen={Boolean(confirmAction)}
        onClose={() => !submittingAction && setConfirmAction(null)}
        onConfirm={handleConfirm}
        loading={submittingAction}
        variant={confirmAction?.type === 'archive' ? 'primary' : 'destructive'}
        title={
          confirmAction?.type === 'archive'
            ? `Archive "${confirmAction?.dept?.name}"?`
            : confirmAction?.force
              ? `Force delete "${confirmAction?.dept?.name}"?`
              : `Delete "${confirmAction?.dept?.name}"?`
        }
        description={
          confirmAction?.type === 'archive'
            ? 'Archiving safely preserves historical records and automatically archives active teams inside this department.'
            : confirmAction?.dependencyNote ||
              'This removes the department record if it has no linked teams or knowledge bases. User accounts and organization records are preserved.'
        }
        confirmText={
          confirmAction?.type === 'archive'
            ? 'Archive Department'
            : confirmAction?.force
              ? 'Force Delete'
              : 'Delete Department'
        }
      />
    </div>
  );
}
