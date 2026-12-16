import Feature from 'ol/Feature';
import Point from 'ol/geom/Point';
import VectorSource from 'ol/source/Vector';
import { createEditingStyle } from 'ol/style/Style';
import { unByKey } from 'ol/Observable';

import type OlMap from 'ol/Map';
import type Overlay from 'ol/Overlay';
import type Layer from 'ol/layer/Layer';
import type MapBrowserEvent from 'ol/MapBrowserEvent';
import type { default as Style, StyleFunction, StyleLike } from 'ol/style/Style';
import type { EventsKey } from 'ol/events';
import type { Coordinate } from 'ol/coordinate';
import type { Pixel } from 'ol/pixel';
import type Popup from './Popup';

export type PopupControllerOptions = {
	map: OlMap,
	popup: Popup,
	popupOverlay: Overlay,
	popupLayerFilter: (layer: Layer) => boolean,
	renderContent: (features: Feature[]) => Node,
	getFeatureKey?: (feature: Feature) => unknown,
	cursorOnlyLayers?: Layer[],
	hitTolerance?: number,
	hideDelayMs?: number,
	isEnabled?: boolean
};

type ShownFeature = {
	feature: Feature
	styleBeforeHighlight: StyleLike | undefined
};

const editingStyles: Record<string, Style[]> = createEditingStyle();
const highlightStyle: StyleFunction = feature => {
	const geometry = feature.getGeometry();
	return geometry === undefined ? undefined : editingStyles[geometry.getType()];
};

export default class PopupController {
	private readonly map: OlMap;
	private readonly popup: Popup;
	private readonly popupOverlay: Overlay;
	private readonly popupLayerFilter: (layer: Layer) => boolean;
	private readonly renderContent: (features: Feature[]) => Node;
	private readonly getFeatureKey: (feature: Feature) => unknown;
	private readonly cursorOnlyLayers: Layer[];
	private readonly hitTolerance: number;
	private readonly hideDelayMs: number;
	private isEnabled: boolean;
	private shownFeatures: ShownFeature[] = [];
	private hideTimeoutId?: ReturnType<typeof setTimeout>;
	private readonly mapEventKeys: EventsKey[];
	private readonly domListenersController = new AbortController();

	constructor(options: PopupControllerOptions) {
		this.map = options.map;
		this.popup = options.popup;
		this.popupOverlay = options.popupOverlay;
		this.popupLayerFilter = options.popupLayerFilter;
		this.renderContent = options.renderContent;
		this.getFeatureKey = options.getFeatureKey ?? (feature => feature);
		this.cursorOnlyLayers = options.cursorOnlyLayers ?? [];
		this.hitTolerance = options.hitTolerance ?? 5;
		this.hideDelayMs = options.hideDelayMs ?? 200;
		this.isEnabled = options.isEnabled ?? true;

		this.mapEventKeys = [
			this.map.on('pointermove', this.handlePointerMove),
			this.map.on('singleclick', this.handleSingleClick)
		];

		const signal = this.domListenersController.signal;
		this.map.getViewport().addEventListener('mouseleave', this.handleViewportMouseLeave, { signal });
		// Capture phase, so the target is still attached even if a click handler inside the popup re-renders its content
		document.addEventListener('click', this.handleDocumentClick, { signal, capture: true });
		document.addEventListener('keydown', this.handleKeyDown, { signal });
	}

	setEnabled(isEnabled: boolean) {
		this.isEnabled = isEnabled;

		if (!isEnabled) {
			this.hide();
			this.setPointerCursor(false);
		}
	}

	rerender() {
		if (!this.isShown) {
			return;
		}

		const currentFeatures = this.findCurrentFeatures(this.shownFeatures.map(shown => this.getFeatureKey(shown.feature)));

		if (currentFeatures.length === 0) {
			this.hide();
			return;
		}

		this.clearHighlight();
		this.highlight(currentFeatures);
		this.popup.setContent(this.renderContent(currentFeatures));

		const geometry = currentFeatures[0].getGeometry();
		if (geometry instanceof Point) {
			this.popupOverlay.setPosition(geometry.getCoordinates());
		}
	}

	readonly hide = () => {
		this.cancelScheduledHide();
		this.popupOverlay.setPosition(undefined);
		this.clearHighlight();
	};

	destroy() {
		this.hide();
		this.setPointerCursor(false);
		unByKey(this.mapEventKeys);
		this.domListenersController.abort();
	}

	private get isShown(): boolean {
		return this.shownFeatures.length > 0;
	}

	private readonly handlePointerMove = (event: MapBrowserEvent<UIEvent>) => {
		if (!this.isEnabled || event.dragging) {
			return;
		}

		const target = event.originalEvent.target;

		if (this.isInsidePopup(target)) {
			this.cancelScheduledHide();
			this.setPointerCursor(false);
			return;
		}

		if (!this.isOnMapSurface(target)) {
			this.setPointerCursor(false);
			this.scheduleHide();
			return;
		}

		const features = this.getPopupFeaturesAt(event.pixel);
		const isTowardsPopup = this.isShown && this.isBetweenPopupAndAnchor(event.pixel);
		const hoverableFeatures = isTowardsPopup
			? features.filter(feature => this.shownFeatures.some(shown => shown.feature === feature))
			: features;
		this.setPointerCursor(hoverableFeatures.length > 0 || this.hasCursorOnlyFeatureAt(event.pixel));

		if (isTowardsPopup) {
			this.cancelScheduledHide();
		} else if (features.length > 0) {
			this.show(features, event.coordinate);
		} else {
			this.scheduleHide();
		}
	};

	private readonly handleSingleClick = (event: MapBrowserEvent<UIEvent>) => {
		if (!this.isEnabled || !this.isOnMapSurface(event.originalEvent.target)) {
			return;
		}

		const features = this.getPopupFeaturesAt(event.pixel);

		if (features.length > 0) {
			this.show(features, event.coordinate);
		} else {
			this.hide();
		}
	};

	private readonly handleViewportMouseLeave = () => {
		if (!this.isEnabled) {
			return;
		}

		this.setPointerCursor(false);
		this.scheduleHide();
	};

	private readonly handleDocumentClick = (event: MouseEvent) => {
		const target = event.target;
		const isInsideMap = target instanceof Node && this.map.getViewport().contains(target);

		if (this.isShown && !isInsideMap) {
			this.hide();
		}
	};

	private readonly handleKeyDown = (event: KeyboardEvent) => {
		if (this.isShown && event.key === 'Escape') {
			this.hide();
		}
	};

	private show(features: Feature[], fallbackPosition: Coordinate) {
		this.cancelScheduledHide();

		if (this.isShowing(features)) {
			return;
		}

		this.hide();
		this.highlight(features);

		this.popup.setContent(this.renderContent(features));

		const geometry = features[0].getGeometry();
		this.popupOverlay.setPosition(geometry instanceof Point ? geometry.getCoordinates() : fallbackPosition);
	}

	private highlight(features: Feature[]) {
		this.shownFeatures = features.map(feature => ({ feature, styleBeforeHighlight: feature.getStyle() }));
		features.forEach(feature => feature.setStyle(highlightStyle));
	}

	private clearHighlight() {
		this.shownFeatures.forEach(({feature, styleBeforeHighlight}) => feature.setStyle(styleBeforeHighlight));
		this.shownFeatures = [];
	}

	// Hit detection only sees layers once they have been rendered, so newly added layers are searched by key instead
	private findCurrentFeatures(keys: unknown[]): Feature[] {
		const featuresByKey = new Map<unknown, Feature>();

		for (const layer of this.map.getAllLayers()) {
			const source = layer.getSource();
			if (!layer.getVisible() || !this.popupLayerFilter(layer) || !(source instanceof VectorSource)) {
				continue;
			}

			for (const feature of source.getFeatures()) {
				const key = this.getFeatureKey(feature);
				if (!featuresByKey.has(key)) {
					featuresByKey.set(key, feature);
				}
			}
		}

		const currentFeatures: Feature[] = [];
		for (const key of keys) {
			const feature = featuresByKey.get(key);
			if (feature !== undefined) {
				currentFeatures.push(feature);
			}
		}
		return currentFeatures;
	}

	private isShowing(features: Feature[]): boolean {
		return features.length === this.shownFeatures.length
			&& features.every(feature => this.shownFeatures.some(shown => shown.feature === feature));
	}

	private scheduleHide() {
		if (!this.isShown || this.hideTimeoutId !== undefined) {
			return;
		}

		this.hideTimeoutId = setTimeout(this.hide, this.hideDelayMs);
	}

	private cancelScheduledHide() {
		clearTimeout(this.hideTimeoutId);
		this.hideTimeoutId = undefined;
	}

	// The pointer crosses the gap between the anchor and the popup on its way to the popup,
	// so other features in that gap must not take over the popup
	private isBetweenPopupAndAnchor(pixel: Pixel): boolean {
		const anchorPosition = this.popupOverlay.getPosition();
		if (anchorPosition === undefined) {
			return false;
		}

		const [anchorX, anchorY] = this.map.getPixelFromCoordinate(anchorPosition);
		const viewportRect = this.map.getViewport().getBoundingClientRect();
		const popupRect = this.popup.popupElement.getBoundingClientRect();
		const popupLeft = popupRect.left - viewportRect.left;
		const popupRight = popupRect.right - viewportRect.left;
		const popupTop = popupRect.top - viewportRect.top;
		const popupBottom = popupRect.bottom - viewportRect.top;
		const [x, y] = pixel;

		return x >= Math.min(popupLeft, anchorX) && x <= Math.max(popupRight, anchorX)
			&& y >= Math.min(popupTop, anchorY) && y <= Math.max(popupBottom, anchorY);
	}

	private isInsidePopup(target: EventTarget | null): boolean {
		return target instanceof Node && this.popup.popupElement.contains(target);
	}

	// OL dispatches pointermove and singleclick for targets in the popup and in map controls as well.
	// A target no longer in the document was removed by a UI re-render, so it is not the map either.
	private isOnMapSurface(target: EventTarget | null): boolean {
		return target instanceof Node
			&& target.isConnected
			&& !this.isInsidePopup(target)
			&& !this.map.getOverlayContainerStopEvent().contains(target);
	}

	private getPopupFeaturesAt(pixel: Pixel): Feature[] {
		const features: Feature[] = [];

		this.map.forEachFeatureAtPixel(
			pixel,
			feature => {
				if (feature instanceof Feature && !features.includes(feature)) {
					features.push(feature);
				}
			},
			{ layerFilter: this.popupLayerFilter, hitTolerance: this.hitTolerance }
		);

		return features;
	}

	private hasCursorOnlyFeatureAt(pixel: Pixel): boolean {
		return this.cursorOnlyLayers.length > 0 && this.map.hasFeatureAtPixel(pixel, {
			layerFilter: layer => this.cursorOnlyLayers.includes(layer),
			hitTolerance: this.hitTolerance
		});
	}

	private setPointerCursor(isPointer: boolean) {
		// Typed as non-null, but OL returns null once the map has no target
		const targetElement: HTMLElement | null = this.map.getTargetElement();
		if (targetElement !== null) {
			targetElement.style.cursor = isPointer ? 'pointer' : '';
		}
	}
}
