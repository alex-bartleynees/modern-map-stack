import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { vi } from 'vitest';
import { App } from './app';

vi.mock('maplibre-gl', () => {
  class MockMap {
    fitBounds = vi.fn();
    on = vi.fn();
    off = vi.fn();
    remove = vi.fn();
    getCanvas = vi.fn(() => ({ style: {} }));
    getLayer = vi.fn();
    getSource = vi.fn();
    setTerrain = vi.fn();
    setSky = vi.fn();
  }
  return {
    default: { Map: MockMap, Marker: vi.fn(), Popup: vi.fn() },
    Map: MockMap,
  };
});

describe('App', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [provideHttpClient()],
    }).compileComponents();
  });

  it('should create the app and render map container', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(fixture.componentInstance).toBeTruthy();
    expect(compiled.querySelector('app-map')).toBeTruthy();
    expect(compiled.querySelector('.map-canvas')).toBeTruthy();
  });
});
