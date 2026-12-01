import { useState } from 'react';
import {
  Banner,
  Button,
  FieldLabel,
  GlassPanel,
  Input,
  Kbd,
  Pill,
  SegmentedNav,
  StatCard,
  StatusPill,
  Table,
  Toolbar,
  type Area,
  type NavItem,
} from './components.js';
import { Icon } from './Icon.js';

const AREAS: { area: Area; label: string; icon: NavItem['icon'] }[] = [
  { area: 'sales', label: 'Sales', icon: 'cart' },
  { area: 'stock', label: 'Stock / receiving', icon: 'box' },
  { area: 'wholesale', label: 'Wholesale', icon: 'truck' },
  { area: 'reports', label: 'Reports', icon: 'chart' },
  { area: 'alerts', label: 'Alerts', icon: 'bell' },
  { area: 'admin', label: 'Admin', icon: 'users' },
];

function Section({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section data-testid={`ds-${id}`} className="space-y-3">
      <h2 className="ds-field-label">{title}</h2>
      {children}
    </section>
  );
}

/**
 * Every design-system component on one page, for docs/design/DESIGN_SYSTEM.md screenshots and a
 * quick visual check of a theme. Reachable only in E2E/spike builds (`?ds=1`); never in production.
 */
export default function Gallery() {
  const [nav, setNav] = useState('sales');
  return (
    <div className="ds-main" data-testid="ds-gallery">
      <h1 className="text-2xl font-bold">DawaTill design system</h1>

      <Section id="glass" title="GlassPanel: levels 0 to 3">
        <div className="grid gap-3 sm:grid-cols-4">
          {([0, 1, 2, 3] as const).map((l) => (
            <GlassPanel key={l} level={l} className="p-4 text-sm">
              <b>Level {l}</b>
              <div className="text-fg-3">{['Inset', 'Panel', 'Raised', 'Overlay'][l]}</div>
            </GlassPanel>
          ))}
        </div>
      </Section>

      <Section id="toolbar" title="Toolbar">
        <Toolbar area="sales" className="justify-between">
          <span className="font-bold">Retail Counter POS</span>
          <span className="flex gap-2 text-xs text-fg-2">
            <span>
              <Kbd>F8</Kbd> Tender
            </span>
            <span>
              <Kbd>F9</Kbd> Exact cash
            </span>
          </span>
          <Button size="sm">Print setup</Button>
        </Toolbar>
      </Section>

      <Section id="nav" title="SegmentedNav (area-coloured)">
        <SegmentedNav
          label="Gallery"
          value={nav}
          onChange={setNav}
          items={AREAS.map((a) => ({
            id: a.area,
            label: a.label,
            area: a.area,
            ...(a.icon ? { icon: a.icon } : {}),
          }))}
        />
      </Section>

      <Section id="buttons" title="Button variants and sizes">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary">Primary</Button>
          <Button>Secondary</Button>
          <Button variant="success">Success</Button>
          <Button variant="danger">Danger</Button>
          <Button variant="warm">Warm</Button>
          <Button variant="ghost">Ghost</Button>
          <Button variant="tonal" area="stock">
            Tonal
          </Button>
          <Button disabled>Disabled</Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm">
            Small
          </Button>
          <Button variant="primary">Medium</Button>
          <Button variant="primary" size="lg">
            Large
          </Button>
          <Button variant="primary" size="xl">
            Extra large
          </Button>
        </div>
      </Section>

      <Section id="pills" title="Pill / Badge and status colours">
        <div className="flex flex-wrap items-center gap-2">
          {AREAS.map((a) => (
            <Pill key={a.area} tone={a.area} dot>
              {a.label}
            </Pill>
          ))}
          <Pill tone="brand">Brand</Pill>
          <Pill>Neutral</Pill>
          <Pill tone="solid-alert">3 unread</Pill>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill status="expired" label="Expired" />
          <StatusPill status="low" label="Low stock" />
          <StatusPill status="ok" label="In stock" />
        </div>
        <div className="grid gap-2 sm:grid-cols-3">
          <Banner tone="expired">Expired batch: sale blocked.</Banner>
          <Banner tone="low">Low stock: 12 strips left.</Banner>
          <Banner tone="ok">All batches in date.</Banner>
        </div>
      </Section>

      <Section id="stats" title="StatCard (colour-coded by area)">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <StatCard
            area="sales"
            icon="cart"
            label="Sales today"
            value="UGX 1,284,500"
            hint="42 sales"
          />
          <StatCard
            area="stock"
            icon="box"
            label="Stock lines"
            value="3,208"
            hint="12 received today"
          />
          <StatCard
            area="wholesale"
            icon="truck"
            label="Receivables"
            value="UGX 3.4M"
            hint="5 accounts"
          />
          <StatCard area="alerts" icon="bell" label="Open alerts" value="7" hint="2 critical" />
        </div>
      </Section>

      <Section id="inputs" title="Input, search and field label">
        <div className="grid gap-3 sm:grid-cols-2">
          <Input large icon="search" placeholder="Type name, generic, 3*drug, or scan…" />
          <div>
            <FieldLabel htmlFor="g-qty">Opening float (UGX)</FieldLabel>
            <Input id="g-qty" className="ds-num" defaultValue="50,000" />
          </div>
        </div>
      </Section>

      <Section id="table" title="Table">
        <Table>
          <thead>
            <tr>
              <th>Product</th>
              <th>Batch</th>
              <th>Expiry</th>
              <th>Status</th>
              <th className="ds-right">Price</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Panadol 500 mg</td>
              <td>PCM-2028</td>
              <td>12/2028</td>
              <td>
                <StatusPill status="ok" />
              </td>
              <td className="ds-right ds-num">UGX 2,500</td>
            </tr>
            <tr aria-selected="true">
              <td>Amoxyl 500 mg</td>
              <td>AMX-2025</td>
              <td>03/2026</td>
              <td>
                <StatusPill status="low" label="Short-dated" />
              </td>
              <td className="ds-right ds-num">UGX 8,500</td>
            </tr>
            <tr>
              <td>Coartem 20/120</td>
              <td>CRT-2024</td>
              <td>01/2025</td>
              <td>
                <StatusPill status="expired" />
              </td>
              <td className="ds-right ds-num">UGX 15,000</td>
            </tr>
          </tbody>
        </Table>
      </Section>

      <Section id="modal" title="Modal / Sheet (a bottom sheet on a phone) and Toast">
        <div className="grid gap-4 md:grid-cols-2">
          <GlassPanel level={3} className="ds-modal !max-w-none !animate-none space-y-3">
            <h3 className="text-xl font-bold">Tender Payment</h3>
            <GlassPanel level={0} className="flex justify-between p-4">
              <div>
                <div className="ds-field-label !mb-0">Payable total</div>
                <div className="ds-num text-3xl font-extrabold">UGX 26,000</div>
              </div>
              <div className="text-right">
                <div className="ds-field-label !mb-0">Change due</div>
                <div className="ds-num text-3xl font-extrabold text-st-ok-ink">UGX 4,000</div>
              </div>
            </GlassPanel>
            <div className="flex justify-end gap-2">
              <Button>Cancel (Esc)</Button>
              <Button variant="success">Complete Sale</Button>
            </div>
          </GlassPanel>
          <div className="space-y-3">
            <GlassPanel level={3} area="sales" className="ds-toast !animate-none">
              <Icon name="sparkle" size={18} />
              <span>Sale UGX 26,000 completed.</span>
            </GlassPanel>
            <GlassPanel level={3} area="alerts" className="ds-toast !animate-none">
              <Icon name="sparkle" size={18} />
              <span>2 batches expire within 30 days.</span>
            </GlassPanel>
          </div>
        </div>
      </Section>
    </div>
  );
}
